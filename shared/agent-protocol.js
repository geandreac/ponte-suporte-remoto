// Mensagens entre o agente (app de computador vinculado a uma conta) e o servidor.
// Validação estrita dos dois lados: nada chega às regras de negócio sem passar por aqui.

import { POWER_ACTIONS } from './power.js';
import { sanitizeName, SESSION_ID_PATTERN } from './protocol.js';
import { MAC_PATTERN, SPKI_PATTERN } from './remote-key.js';

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE = /^[2-9A-HJKMNP-Z]{8}$/;
const AGENT_STATES = new Set(['sleeping', 'shutting_down']);
const AGENT_ACTIONS = POWER_ACTIONS.filter((a) => a !== 'wake');

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const ok = (value) => ({ ok: true, value });
const fail = (error) => ({ ok: false, error });
const text = (v, max) => (typeof v === 'string' ? sanitizeName(v).slice(0, max) : '');

// O que o computador permite. Tudo desligado por padrão; quem liga é a pessoa, no próprio PC.
export function normalizeAgentCapabilities(input) {
  const src = isObject(input) ? input : {};
  const power = Array.isArray(src.power) ? AGENT_ACTIONS.filter((a) => src.power.includes(a)) : [];
  // `remote`: o acesso sem supervisão está ligado neste PC e alcançável pelo servidor. Só o ID
  // público do computador; a autorização de cada celular continua sendo feita no próprio PC.
  const remote = isObject(src.remote) && typeof src.remote.deviceId === 'string' && SESSION_ID_PATTERN.test(src.remote.deviceId)
    ? { deviceId: src.remote.deviceId } : null;
  return { power, wakeRelay: src.wakeRelay === true, telemetry: src.telemetry === true, remote };
}

// Situação de um pedido para autorizar um celular (ver shared/remote-key.js).
export const REMOTE_AUTH_STATUS = Object.freeze({
  pending: 'pending', // enviado ao computador
  showing: 'showing', // código na tela do computador
  verifying: 'verifying', // celular enviou a chave; computador conferindo
  approved: 'approved',
  wrong_code: 'wrong_code',
  cancelled: 'cancelled', // cancelado no computador ou no celular
  busy: 'busy', // computador em sessão (ninguém autoriza controlando o PC à distância)
  unavailable: 'unavailable', // acesso sem supervisão desligado no PC
  expired: 'expired',
  failed: 'failed',
});
export const REMOTE_AUTH_FINAL = new Set(['approved', 'wrong_code', 'cancelled', 'busy', 'unavailable', 'expired', 'failed']);
const AGENT_REMOTE_STATUS = new Set(['showing', 'approved', 'wrong_code', 'cancelled', 'busy', 'unavailable', 'expired', 'failed']);

// Servidor → agente: etapas do pedido de autorização.
export function validateRemoteAuth(msg) {
  if (!isObject(msg) || typeof msg.requestId !== 'string' || !UUID.test(msg.requestId)) return fail('invalid_message');
  switch (msg.phase) {
    case 'start':
      return ok({ requestId: msg.requestId, phase: 'start', name: text(msg.name, 64) });
    case 'complete':
      if (typeof msg.publicKey !== 'string' || !SPKI_PATTERN.test(msg.publicKey)) return fail('invalid_message');
      if (typeof msg.mac !== 'string' || !MAC_PATTERN.test(msg.mac)) return fail('invalid_message');
      return ok({ requestId: msg.requestId, phase: 'complete', publicKey: msg.publicKey, mac: msg.mac });
    case 'cancel':
      return ok({ requestId: msg.requestId, phase: 'cancel' });
    default:
      return fail('invalid_message');
  }
}

const num = (v, min, max) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null);
const BIG = Number.MAX_SAFE_INTEGER;

// Métricas: valor ausente ou inválido vira null ("sensor indisponível"), nunca um número inventado.
export function normalizeTelemetry(input) {
  const m = isObject(input) ? input : {};
  return {
    cpuPercent: num(m.cpuPercent, 0, 100),
    memTotal: num(m.memTotal, 0, BIG),
    memUsed: num(m.memUsed, 0, BIG),
    diskTotal: num(m.diskTotal, 0, BIG),
    diskFree: num(m.diskFree, 0, BIG),
    uptimeSec: num(m.uptimeSec, 0, 10 * 365 * 86_400),
    cpuTempC: num(m.cpuTempC, -40, 150),
    gpuTempC: num(m.gpuTempC, -40, 150),
    netRxBps: num(m.netRxBps, 0, BIG),
    netTxBps: num(m.netTxBps, 0, BIG),
    osVersion: text(m.osVersion, 64),
  };
}

function identity(msg) {
  if (typeof msg.deviceId !== 'string' || !SESSION_ID_PATTERN.test(msg.deviceId)) return null;
  if (typeof msg.signature !== 'string' || msg.signature.length > 200 || !B64.test(msg.signature)) return null;
  return {
    deviceId: msg.deviceId,
    signature: msg.signature,
    name: text(msg.name, 64),
    os: text(msg.os, 64),
    agentVersion: text(msg.agentVersion, 32),
    capabilities: normalizeAgentCapabilities(msg.capabilities),
  };
}

// Agente → servidor.
export function validateAgentMessage(msg) {
  if (!isObject(msg) || typeof msg.type !== 'string') return fail('invalid_message');
  switch (msg.type) {
    case 'agent:pair': {
      const id = identity(msg);
      const code = typeof msg.code === 'string' ? msg.code.replace(/[\s-]/g, '').toUpperCase() : '';
      if (!id || !CODE.test(code)) return fail('invalid_pairing');
      if (typeof msg.publicKey !== 'string' || msg.publicKey.length > 200 || !B64.test(msg.publicKey)) return fail('invalid_pairing');
      return ok({ type: msg.type, ...id, code, publicKey: msg.publicKey });
    }
    case 'agent:auth': {
      const id = identity(msg);
      return id ? ok({ type: msg.type, ...id }) : fail('invalid_device');
    }
    case 'agent:unpair':
      return ok({ type: msg.type });
    case 'agent:capabilities':
      return ok({ type: msg.type, capabilities: normalizeAgentCapabilities(msg.capabilities) });
    case 'agent:telemetry':
      return ok({ type: msg.type, metrics: normalizeTelemetry(msg.metrics) });
    case 'agent:state':
      return AGENT_STATES.has(msg.state) ? ok({ type: msg.type, state: msg.state }) : fail('invalid_message');
    case 'agent:remote-auth-update':
      if (typeof msg.requestId !== 'string' || !UUID.test(msg.requestId) || !AGENT_REMOTE_STATUS.has(msg.status)) return fail('invalid_message');
      return ok({ type: msg.type, requestId: msg.requestId, status: msg.status });
    case 'agent:command-update': {
      if (typeof msg.id !== 'string' || !UUID.test(msg.id)) return fail('invalid_message');
      if (msg.phase === 'received') return ok({ type: msg.type, id: msg.id, phase: 'received' });
      if (msg.phase !== 'result' || typeof msg.ok !== 'boolean') return fail('invalid_message');
      const error = typeof msg.error === 'string' ? msg.error.replace(/[^a-z_]/g, '').slice(0, 40) : '';
      return ok({ type: msg.type, id: msg.id, phase: 'result', ok: msg.ok, error });
    }
    default:
      return fail('unknown_type');
  }
}

// Servidor → agente: comandos. O agente revalida tudo; nunca executa algo fora da lista.
export function validateAgentCommand(msg) {
  if (!isObject(msg) || typeof msg.id !== 'string' || !UUID.test(msg.id)) return fail('invalid_command');
  if (!POWER_ACTIONS.includes(msg.action)) return fail('invalid_action');
  const ttlMs = Number.isInteger(msg.ttlMs) && msg.ttlMs > 0 && msg.ttlMs <= 120_000 ? msg.ttlMs : 30_000;
  const out = { id: msg.id, action: msg.action, ttlMs };
  if (msg.action === 'wake') {
    out.mac = typeof msg.mac === 'string' ? msg.mac : '';
    out.broadcast = typeof msg.broadcast === 'string' ? msg.broadcast : '';
  } else {
    out.reason = text(msg.reason, 120);
    out.delaySeconds = Number.isInteger(msg.delaySeconds) ? msg.delaySeconds : 30;
  }
  return ok(out);
}
