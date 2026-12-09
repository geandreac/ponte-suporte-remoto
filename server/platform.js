// Regras de negócio da plataforma de gerenciamento: contas, navegadores conectados, vínculo de
// computadores, comandos de energia, telemetria e histórico.
//
// Não conhece HTTP nem WebSocket: recebe dados já validados e devolve resultados. As camadas de
// rede (server/api.js, server/agent-hub.js, server/live.js) só traduzem.
//
// Princípios:
// - Isolamento: toda leitura/escrita filtra pelo usuário dono. Nunca se busca um computador só
//   pelo ID quando a ação vem de um usuário.
// - Nenhum comando é dado como executado só por ter sido enviado (ver shared/power.js).
// - Comandos destrutivos nunca ficam na fila para depois: computador offline = falha imediata.

import { createHash, randomUUID } from 'node:crypto';
import { checkPassword } from '../shared/password-policy.js';
import { REMOTE_AUTH_FINAL } from '../shared/agent-protocol.js';
import { ACTION_INFO, clampDelay, FINAL_STATUS, normalizeBroadcast, normalizeMac } from '../shared/power.js';
import { MAC_PATTERN, SPKI_PATTERN } from '../shared/remote-key.js';
import { sanitizeName } from '../shared/protocol.js';
import { transaction } from './db.js';
import { dummyHash, hashPassword, verifyPassword } from './passwords.js';
import { randomSecret, randomToken } from './crypto-utils.js';

export const PLATFORM_DEFAULTS = Object.freeze({
  sessionIdleMs: 7 * 24 * 60 * 60_000,
  sessionAbsoluteMs: 30 * 24 * 60 * 60_000,
  pairingTtlMs: 10 * 60_000,
  commandTtlMs: 30_000, // prazo para o agente confirmar o recebimento
  eventRetentionDays: 90,
  registration: 'first-user', // 'open' | 'first-user' | 'closed'
  remoteAuthTtlMs: 3 * 60_000, // pedido para autorizar um celular
});

// Janela para confirmar o efeito depois de executado.
const CONFIRM_WINDOW_MS = {
  shutdown: 12 * 60_000, restart: 12 * 60_000, sleep: 3 * 60_000, wake: 4 * 60_000,
};
const TRANSIENT_MS = { restarting: 12 * 60_000, starting: 4 * 60_000 };
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,63}$/;
const IDEMPOTENCY = /^[A-Za-z0-9_-]{8,64}$/;

export const hashToken = (value) => createHash('sha256').update(String(value)).digest('hex');
const json = (value, fallback) => {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

export function createPlatform({ db, now = Date.now, audit = { log() {} }, options = {} }) {
  const opts = { ...PLATFORM_DEFAULTS, ...options };
  const agents = new Map(); // deviceId -> { send(type, data), close(code), ip, networkHint }
  const telemetry = new Map(); // deviceId -> { at, metrics }
  const transient = new Map(); // deviceId -> { state, until }
  const listeners = new Set(); // (userId, type, data) => void
  const commandTimers = new Map();
  const remoteAuths = new Map(); // requestId -> { id, userId, deviceId, remoteDeviceId, status, expiresAt }

  const publish = (userId, type, data) => {
    for (const l of listeners) l(userId, type, data);
  };

  /* ---------- Histórico ---------- */

  function recordEvent(userId, type, { deviceId = null, ...detail } = {}) {
    const t = now();
    const { lastInsertRowid } = db.prepare(
      'INSERT INTO events (user_id, device_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(userId, deviceId, type, JSON.stringify(detail), t);
    const event = { id: Number(lastInsertRowid), deviceId, type, detail, createdAt: t };
    publish(userId, 'event', event);
    return event;
  }

  function listEvents(userId, { before = null, limit = 50, deviceId = null } = {}) {
    const n = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 200);
    const rows = db.prepare(`
      SELECT id, device_id, type, detail, created_at FROM events
      WHERE user_id = ? AND (? IS NULL OR id < ?) AND (? IS NULL OR device_id = ?)
      ORDER BY id DESC LIMIT ?`).all(userId, before, before, deviceId, deviceId, n);
    return rows.map((r) => ({ id: r.id, deviceId: r.device_id, type: r.type, detail: json(r.detail, {}), createdAt: r.created_at }));
  }

  /* ---------- Contas ---------- */

  const userCount = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const publicUser = (u) => (u ? { id: u.id, email: u.email, name: u.name, createdAt: u.created_at } : null);

  function registrationOpen() {
    if (opts.registration === 'open') return true;
    if (opts.registration === 'first-user') return userCount() === 0;
    return false;
  }

  async function register({ email, password, name }) {
    if (!registrationOpen()) return { ok: false, error: 'registration_closed' };
    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const cleanName = sanitizeName(name);
    if (!EMAIL.test(cleanEmail)) return { ok: false, error: 'invalid_email' };
    if (!cleanName) return { ok: false, error: 'invalid_name' };
    const policy = checkPassword(password, { context: 'account' });
    if (!policy.ok) return { ok: false, error: 'weak_password', problems: policy.problems };
    const hash = await hashPassword(password);
    const t = now();
    const id = randomUUID();
    try {
      db.prepare('INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, cleanEmail, cleanName, hash, t, t);
    } catch {
      return { ok: false, error: 'email_taken' };
    }
    recordEvent(id, 'account_created');
    audit.log('account_created', { userId: id });
    return { ok: true, user: publicUser(getUser(id)) };
  }

  const getUser = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null;

  async function login({ email, password, label = '' }) {
    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(cleanEmail);
    // Sem conta, ainda calcula um hash: mesma demora, não revela quais e-mails existem.
    const valid = await verifyPassword(String(password ?? ''), user?.password_hash ?? await dummyHash());
    if (!user || !valid) {
      if (user) recordEvent(user.id, 'login_failed');
      return { ok: false, error: 'invalid_login' };
    }
    const token = randomToken(32);
    const t = now();
    const id = hashToken(token);
    db.prepare('INSERT INTO web_sessions (id, user_id, label, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, user.id, sanitizeName(label).slice(0, 64), t, t, t + opts.sessionAbsoluteMs);
    recordEvent(user.id, 'login', { session: id.slice(0, 8) });
    return { ok: true, token, user: publicUser(user), maxAgeMs: opts.sessionAbsoluteMs };
  }

  // Valida o cookie: expiração absoluta e por inatividade. Renova o "visto por último".
  function authenticate(token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 128) return null;
    const id = hashToken(token);
    const row = db.prepare('SELECT * FROM web_sessions WHERE id = ?').get(id);
    const t = now();
    if (!row) return null;
    if (row.expires_at <= t || row.last_seen_at + opts.sessionIdleMs <= t) {
      db.prepare('DELETE FROM web_sessions WHERE id = ?').run(id);
      return null;
    }
    if (t - row.last_seen_at > 60_000) db.prepare('UPDATE web_sessions SET last_seen_at = ? WHERE id = ?').run(t, id);
    const user = getUser(row.user_id);
    return user ? { user: publicUser(user), sessionId: id } : null;
  }

  function logout(sessionId) {
    db.prepare('DELETE FROM web_sessions WHERE id = ?').run(sessionId);
  }

  function listSessions(userId, currentId) {
    return db.prepare('SELECT id, label, created_at, last_seen_at, expires_at FROM web_sessions WHERE user_id = ? ORDER BY last_seen_at DESC')
      .all(userId)
      .map((r) => ({
        id: r.id.slice(0, 16), label: r.label, createdAt: r.created_at, lastSeenAt: r.last_seen_at, current: r.id === currentId,
      }));
  }

  // O ID exposto é um prefixo do hash (o hash inteiro nunca sai do servidor).
  function revokeSession(userId, shortId) {
    if (typeof shortId !== 'string' || !/^[0-9a-f]{16}$/.test(shortId)) return { ok: false, error: 'not_found' };
    const row = db.prepare("SELECT id FROM web_sessions WHERE user_id = ? AND substr(id, 1, 16) = ?").get(userId, shortId);
    if (!row) return { ok: false, error: 'not_found' };
    db.prepare('DELETE FROM web_sessions WHERE id = ?').run(row.id);
    recordEvent(userId, 'session_revoked', { session: shortId.slice(0, 8) });
    publish(userId, 'session-revoked', { sessionId: row.id });
    return { ok: true };
  }

  async function changePassword(userId, { current, next }) {
    const user = getUser(userId);
    if (!user || !(await verifyPassword(String(current ?? ''), user.password_hash))) return { ok: false, error: 'invalid_login' };
    const policy = checkPassword(next, { context: 'account' });
    if (!policy.ok) return { ok: false, error: 'weak_password', problems: policy.problems };
    db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(await hashPassword(next), now(), userId);
    recordEvent(userId, 'password_changed');
    return { ok: true };
  }

  /* ---------- Vínculo de computadores ---------- */

  function createPairingCode(userId) {
    const code = randomSecret(8);
    const t = now();
    db.prepare('DELETE FROM pairing_codes WHERE user_id = ? AND (used_at IS NOT NULL OR expires_at <= ?)').run(userId, t);
    const active = db.prepare('SELECT COUNT(*) AS n FROM pairing_codes WHERE user_id = ?').get(userId).n;
    if (active >= 5) return { ok: false, error: 'too_many_codes' };
    db.prepare('INSERT INTO pairing_codes (code_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(hashToken(code), userId, t, t + opts.pairingTtlMs);
    return { ok: true, code, expiresAt: t + opts.pairingTtlMs };
  }

  // Chamado pelo canal do agente depois de a assinatura ser verificada.
  function pairDevice({ code, deviceId, publicKey, name, os, agentVersion, capabilities }) {
    const t = now();
    return transaction(db, () => {
      const row = db.prepare('SELECT * FROM pairing_codes WHERE code_hash = ?').get(hashToken(code));
      if (!row || row.used_at || row.expires_at <= t) return { ok: false, error: 'invalid_code' };
      const existing = db.prepare('SELECT user_id FROM devices WHERE id = ? OR public_key = ?').get(deviceId, publicKey);
      if (existing && existing.user_id !== row.user_id) return { ok: false, error: 'device_owned' };
      db.prepare('UPDATE pairing_codes SET used_at = ? WHERE code_hash = ?').run(t, row.code_hash);
      if (existing) {
        db.prepare('UPDATE devices SET name = ?, os = ?, agent_version = ?, capabilities = ? WHERE id = ?')
          .run(name, os, agentVersion, JSON.stringify(capabilities), deviceId);
      } else {
        db.prepare(`INSERT INTO devices (id, user_id, name, public_key, os, agent_version, capabilities, paired_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(deviceId, row.user_id, name || 'Computador', publicKey, os, agentVersion,
          JSON.stringify(capabilities), t);
      }
      return { ok: true, userId: row.user_id };
    });
  }

  const deviceRow = (deviceId) => db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId) ?? null;
  const ownedDevice = (userId, deviceId) => (typeof deviceId === 'string'
    ? db.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?').get(deviceId, userId) ?? null
    : null);

  function deviceState(row) {
    const t = now();
    const tr = transient.get(row.id);
    const active = tr && tr.until > t ? tr.state : null;
    if (agents.has(row.id)) return active === 'shutting_down' || active === 'restarting' ? active : 'online';
    if (active === 'restarting' || active === 'starting') return active;
    if (row.last_state === 'sleeping') return 'sleeping';
    if (!row.last_seen_at) return 'unknown';
    return 'offline';
  }

  function presentDevice(row) {
    const tel = telemetry.get(row.id);
    return {
      id: row.id,
      name: row.name,
      os: row.os,
      agentVersion: row.agent_version,
      capabilities: json(row.capabilities, {}),
      state: deviceState(row),
      agentConnected: agents.has(row.id),
      lastSeenAt: agents.has(row.id) ? now() : row.last_seen_at,
      pairedAt: row.paired_at,
      network: { macAddress: row.mac_address, broadcastAddress: row.broadcast_address, wolEnabled: row.wol_enabled === 1 },
      telemetry: tel ? { at: tel.at, ...tel.metrics } : null,
    };
  }

  function listDevices(userId) {
    return db.prepare('SELECT * FROM devices WHERE user_id = ? ORDER BY paired_at').all(userId).map(presentDevice);
  }

  function getDevice(userId, deviceId) {
    const row = ownedDevice(userId, deviceId);
    return row ? presentDevice(row) : null;
  }

  function publishDevice(deviceId) {
    const row = deviceRow(deviceId);
    if (row) publish(row.user_id, 'device', presentDevice(row));
  }

  function updateDevice(userId, deviceId, input) {
    const row = ownedDevice(userId, deviceId);
    if (!row) return { ok: false, error: 'not_found' };
    const changes = {};
    if (input.name !== undefined) {
      const name = sanitizeName(input.name);
      if (!name) return { ok: false, error: 'invalid_name' };
      changes.name = name;
    }
    if (input.macAddress !== undefined) {
      if (input.macAddress === '' || input.macAddress === null) changes.mac_address = null;
      else {
        const mac = normalizeMac(input.macAddress);
        if (!mac) return { ok: false, error: 'invalid_mac' };
        changes.mac_address = mac;
      }
    }
    if (input.broadcastAddress !== undefined) {
      const b = normalizeBroadcast(input.broadcastAddress);
      if (!b) return { ok: false, error: 'invalid_broadcast' };
      changes.broadcast_address = b;
    }
    if (input.wolEnabled !== undefined) changes.wol_enabled = input.wolEnabled === true ? 1 : 0;
    const keys = Object.keys(changes);
    if (keys.length) {
      db.prepare(`UPDATE devices SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND user_id = ?`)
        .run(...keys.map((k) => changes[k]), deviceId, userId);
      recordEvent(userId, 'device_updated', { deviceId, fields: keys });
      publishDevice(deviceId);
    }
    return { ok: true, device: getDevice(userId, deviceId) };
  }

  // Remove o vínculo: o computador sai da conta e o agente é desconectado na hora.
  function removeDevice(userId, deviceId, eventType = 'device_removed') {
    const row = ownedDevice(userId, deviceId);
    if (!row) return { ok: false, error: 'not_found' };
    db.prepare('DELETE FROM devices WHERE id = ? AND user_id = ?').run(deviceId, userId);
    const agent = agents.get(deviceId);
    if (agent) {
      agent.send('agent:unpaired', {});
      agent.close(4003, 'unpaired');
      agents.delete(deviceId);
    }
    telemetry.delete(deviceId);
    transient.delete(deviceId);
    recordEvent(userId, eventType, { deviceId, name: row.name });
    audit.log('device_removed', { userId, deviceId });
    publish(userId, 'device-removed', { id: deviceId });
    return { ok: true };
  }

  // Desvinculado no próprio computador (a pessoa clicou em "Desvincular" lá).
  function agentUnpair(deviceId) {
    const row = deviceRow(deviceId);
    if (!row) return { ok: false };
    const result = removeDevice(row.user_id, deviceId, 'device_unpaired_locally');
    return result;
  }

  /* ---------- Canal do agente ---------- */

  function agentConnected(deviceId, conn) {
    const row = deviceRow(deviceId);
    if (!row) return { ok: false, error: 'not_paired' };
    const previous = agents.get(deviceId);
    if (previous && previous !== conn) previous.close(4001, 'replaced');
    agents.set(deviceId, conn);
    const t = now();
    const wasOffline = row.last_state !== 'online';
    db.prepare("UPDATE devices SET last_seen_at = ?, last_state = 'online', network_hint = ?, os = ?, agent_version = ?, capabilities = ? WHERE id = ?")
      .run(t, conn.networkHint ?? null, conn.os ?? row.os, conn.agentVersion ?? row.agent_version,
        JSON.stringify(conn.capabilities ?? json(row.capabilities, {})), deviceId);
    transient.delete(deviceId);
    if (wasOffline) recordEvent(row.user_id, 'device_online', { deviceId, name: row.name });
    // Confirmações que dependem do retorno do computador.
    for (const cmd of openCommands(deviceId, ['restart', 'wake'])) {
      if (cmd.status === 'executed') finishCommand(cmd.id, 'confirmed');
    }
    publishDevice(deviceId);
    return { ok: true, userId: row.user_id, name: row.name };
  }

  function agentDisconnected(deviceId, conn) {
    if (agents.get(deviceId) !== conn) return;
    agents.delete(deviceId);
    telemetry.delete(deviceId);
    const row = deviceRow(deviceId);
    if (!row) return;
    const t = now();
    let state = row.last_state === 'sleeping' ? 'sleeping' : 'offline';
    for (const cmd of openCommands(deviceId, ['shutdown', 'restart', 'sleep'])) {
      if (cmd.status !== 'executed') continue;
      if (cmd.action === 'sleep') state = 'sleeping';
      if (cmd.action === 'restart') transient.set(deviceId, { state: 'restarting', until: t + TRANSIENT_MS.restarting });
      else finishCommand(cmd.id, 'confirmed');
    }
    db.prepare('UPDATE devices SET last_seen_at = ?, last_state = ? WHERE id = ?').run(t, state, deviceId);
    recordEvent(row.user_id, state === 'sleeping' ? 'device_sleeping' : 'device_offline', { deviceId, name: row.name });
    publishDevice(deviceId);
  }

  function agentTelemetry(deviceId, metrics) {
    if (!agents.has(deviceId)) return;
    telemetry.set(deviceId, { at: now(), metrics });
    publishDevice(deviceId);
  }

  // O agente avisa antes de suspender/desligar por conta própria (ou pela ação do usuário no PC).
  function agentState(deviceId, state) {
    const row = deviceRow(deviceId);
    if (!row) return;
    if (state === 'sleeping') {
      db.prepare("UPDATE devices SET last_state = 'sleeping' WHERE id = ?").run(deviceId);
      for (const cmd of openCommands(deviceId, ['sleep'])) if (cmd.status === 'executed') finishCommand(cmd.id, 'confirmed');
    } else if (state === 'shutting_down') {
      transient.set(deviceId, { state, until: now() + 15 * 60_000 });
    }
    publishDevice(deviceId);
  }

  /* ---------- Comandos ---------- */

  const commandRow = (id) => db.prepare('SELECT * FROM commands WHERE id = ?').get(id) ?? null;
  const openCommands = (deviceId, actions) => db.prepare(`
      SELECT * FROM commands WHERE device_id = ? AND status IN ('pending','sent','received','executed')
      AND action IN (${actions.map(() => '?').join(',')})`).all(deviceId, ...actions);

  function presentCommand(r) {
    return {
      id: r.id, deviceId: r.device_id, action: r.action, status: r.status, error: r.error, reason: r.reason, source: r.source,
      createdAt: r.created_at, sentAt: r.sent_at, receivedAt: r.received_at, executedAt: r.executed_at, finishedAt: r.finished_at,
    };
  }

  function getCommand(userId, id) {
    const r = typeof id === 'string' ? db.prepare('SELECT * FROM commands WHERE id = ? AND user_id = ?').get(id, userId) : null;
    return r ? presentCommand(r) : null;
  }

  function listCommands(userId, deviceId, limit = 20) {
    return db.prepare('SELECT * FROM commands WHERE user_id = ? AND device_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(userId, deviceId, Math.min(limit, 100)).map(presentCommand);
  }

  function setStatus(id, status, extra = {}) {
    const cmd = commandRow(id);
    if (!cmd || FINAL_STATUS.has(cmd.status)) return null;
    const t = now();
    const column = { sent: 'sent_at', received: 'received_at', executed: 'executed_at' }[status];
    const fields = { status, ...(column ? { [column]: t } : {}), ...(FINAL_STATUS.has(status) ? { finished_at: t } : {}), ...extra };
    const keys = Object.keys(fields);
    db.prepare(`UPDATE commands SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => fields[k]), id);
    const updated = commandRow(id);
    publish(updated.user_id, 'command', presentCommand(updated));
    if (FINAL_STATUS.has(status)) {
      clearTimeout(commandTimers.get(id));
      commandTimers.delete(id);
      recordEvent(updated.user_id, `command_${status}`, {
        deviceId: updated.device_id, commandId: id, action: updated.action, error: updated.error ?? undefined, source: updated.source,
      });
    }
    return updated;
  }

  const finishCommand = (id, status, error = null) => setStatus(id, status, error ? { error } : {});

  function schedule(id, ms, fn) {
    clearTimeout(commandTimers.get(id));
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    commandTimers.set(id, timer);
  }

  // Escolhe quem envia o pacote mágico: outro computador da mesma conta, online, na mesma rede
  // (mesmo endereço público visto pelo servidor) e com a capacidade de enviar.
  function pickRelay(userId, target) {
    for (const [id, agent] of agents) {
      if (id === target.id) continue;
      const row = deviceRow(id);
      if (!row || row.user_id !== userId || !json(row.capabilities, {}).wakeRelay) continue;
      if (target.network_hint && agent.networkHint === target.network_hint) return { id, agent };
    }
    return null;
  }

  function createCommand(userId, deviceId, { action, idempotencyKey, reason = '', delaySeconds, source = 'user' }) {
    if (!Object.hasOwn(ACTION_INFO, action)) return { ok: false, error: 'invalid_action' };
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY.test(idempotencyKey)) return { ok: false, error: 'invalid_idempotency_key' };
    const device = ownedDevice(userId, deviceId);
    if (!device) return { ok: false, error: 'not_found' };
    const repeated = db.prepare('SELECT * FROM commands WHERE user_id = ? AND idempotency_key = ?').get(userId, idempotencyKey);
    if (repeated) {
      return repeated.device_id === deviceId && repeated.action === action
        ? { ok: true, command: presentCommand(repeated), repeated: true }
        : { ok: false, error: 'idempotency_conflict' };
    }
    const caps = json(device.capabilities, {});
    let relay = null;
    let error = null;
    if (action === 'wake') {
      if (agents.has(deviceId)) error = 'already_online';
      else if (!device.wol_enabled || !device.mac_address) error = 'wol_not_configured';
      else if (!(relay = pickRelay(userId, device))) error = 'no_relay';
    } else if (!agents.has(deviceId)) error = 'device_offline';
    else if (!caps.power?.includes?.(action)) error = 'not_permitted_on_device';

    const t = now();
    const id = randomUUID();
    db.prepare(`INSERT INTO commands (id, user_id, device_id, relay_device_id, action, status, idempotency_key, reason, source,
      error, created_at, expires_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, userId, deviceId, relay?.id ?? null, action, error ? 'rejected' : 'pending', idempotencyKey,
        sanitizeName(reason).slice(0, 120), source, error, t, t + opts.commandTtlMs, error ? t : null);
    audit.log('command_created', { userId, deviceId, commandId: id, action, rejected: error ?? undefined });
    if (error) {
      recordEvent(userId, 'command_rejected', { deviceId, commandId: id, action, error, source });
      return { ok: true, command: presentCommand(commandRow(id)) };
    }

    const agent = relay?.agent ?? agents.get(deviceId);
    const payload = action === 'wake'
      ? { id, action, ttlMs: opts.commandTtlMs, mac: device.mac_address, broadcast: device.broadcast_address ?? '255.255.255.255' }
      : { id, action, ttlMs: opts.commandTtlMs, reason: sanitizeName(reason).slice(0, 120), delaySeconds: clampDelay(delaySeconds) };
    agent.send('agent:command', payload);
    setStatus(id, 'sent');
    schedule(id, opts.commandTtlMs, () => {
      const c = commandRow(id);
      if (c && (c.status === 'pending' || c.status === 'sent')) finishCommand(id, 'expired', 'no_ack');
    });
    return { ok: true, command: presentCommand(commandRow(id)) };
  }

  // Respostas do agente. Só valem para comandos destinados a ele (ou que ele retransmite).
  function agentCommandUpdate(deviceId, { id, phase, ok, error }) {
    const cmd = commandRow(id);
    if (!cmd || (cmd.device_id !== deviceId && cmd.relay_device_id !== deviceId)) return;
    if (phase === 'received' && cmd.status === 'sent') {
      setStatus(id, 'received');
      return;
    }
    if (phase !== 'result' || !['sent', 'received'].includes(cmd.status)) return;
    if (!ok) {
      finishCommand(id, cmd.status === 'sent' ? 'rejected' : 'failed', String(error ?? 'failed').slice(0, 40));
      return;
    }
    setStatus(id, 'executed');
    const t = now();
    if (cmd.action === 'lock' || cmd.action === 'cancel_shutdown') {
      if (cmd.action === 'cancel_shutdown') transient.delete(cmd.device_id);
      finishCommand(id, 'confirmed');
    } else if (cmd.action === 'wake') {
      transient.set(cmd.device_id, { state: 'starting', until: t + TRANSIENT_MS.starting });
      publishDevice(cmd.device_id);
    } else if (cmd.action === 'shutdown' || cmd.action === 'restart') {
      transient.set(cmd.device_id, { state: cmd.action === 'shutdown' ? 'shutting_down' : 'restarting', until: t + CONFIRM_WINDOW_MS[cmd.action] });
      publishDevice(cmd.device_id);
    }
    const window = CONFIRM_WINDOW_MS[cmd.action];
    if (window) {
      schedule(id, window, () => {
        const c = commandRow(id);
        if (c?.status === 'executed') {
          transient.delete(c.device_id);
          finishCommand(id, 'failed', 'not_confirmed');
          publishDevice(c.device_id);
        }
      });
    }
  }

  /* ---------- Autorizar celular para acesso remoto ---------- */
  // O servidor só repassa: quem decide é o computador, com o código mostrado na tela dele.
  // Nada disso é guardado no banco; um pedido vive alguns minutos na memória.

  const presentRemoteAuth = (r) => ({
    id: r.id, deviceId: r.deviceId, remoteDeviceId: r.remoteDeviceId, status: r.status, expiresAt: r.expiresAt,
  });

  function setRemoteAuth(r, status) {
    if (REMOTE_AUTH_FINAL.has(r.status)) return;
    r.status = status;
    publish(r.userId, 'remote-auth', presentRemoteAuth(r));
    if (!REMOTE_AUTH_FINAL.has(status)) return;
    clearTimeout(r.timer);
    // Fica consultável por um tempo curto (o celular pode ter perdido o evento ao vivo).
    r.timer = setTimeout(() => remoteAuths.delete(r.id), 5 * 60_000);
    r.timer.unref?.();
    if (status === 'approved') recordEvent(r.userId, 'remote_key_authorized', { deviceId: r.deviceId, name: r.deviceName });
    else if (status === 'wrong_code') recordEvent(r.userId, 'remote_key_rejected', { deviceId: r.deviceId, name: r.deviceName });
  }

  function startRemoteAuth(userId, deviceId, { name } = {}) {
    const row = ownedDevice(userId, deviceId);
    if (!row) return { error: 'not_found' };
    const agent = agents.get(deviceId);
    if (!agent) return { error: 'device_offline' };
    const remote = json(row.capabilities, {}).remote;
    if (!remote?.deviceId) return { error: 'remote_unavailable' };
    // Um pedido por vez para cada computador.
    for (const r of remoteAuths.values()) {
      if (r.deviceId === deviceId && !REMOTE_AUTH_FINAL.has(r.status)) {
        agent.send('agent:remote-auth', { requestId: r.id, phase: 'cancel' });
        setRemoteAuth(r, 'cancelled');
      }
    }
    const label = sanitizeName(typeof name === 'string' ? name : '').slice(0, 64) || 'Celular';
    const r = {
      id: randomUUID(), userId, deviceId, deviceName: row.name, remoteDeviceId: remote.deviceId, name: label,
      status: 'pending', expiresAt: now() + opts.remoteAuthTtlMs,
    };
    r.timer = setTimeout(() => {
      if (REMOTE_AUTH_FINAL.has(r.status)) return;
      agents.get(deviceId)?.send('agent:remote-auth', { requestId: r.id, phase: 'cancel' });
      setRemoteAuth(r, 'expired');
    }, opts.remoteAuthTtlMs);
    r.timer.unref?.();
    remoteAuths.set(r.id, r);
    agent.send('agent:remote-auth', { requestId: r.id, phase: 'start', name: label });
    audit.log('remote_auth_started', { userId, deviceId });
    return { ok: true, request: { ...presentRemoteAuth(r), name: label } };
  }

  const ownedRemoteAuth = (userId, id) => {
    const r = remoteAuths.get(id);
    return r && r.userId === userId ? r : null;
  };

  function getRemoteAuth(userId, id) {
    const r = ownedRemoteAuth(userId, id);
    return r ? { request: presentRemoteAuth(r) } : { error: 'not_found' };
  }

  function completeRemoteAuth(userId, id, { publicKey, mac } = {}) {
    const r = ownedRemoteAuth(userId, id);
    if (!r) return { error: 'not_found' };
    if (typeof publicKey !== 'string' || !SPKI_PATTERN.test(publicKey) || typeof mac !== 'string' || !MAC_PATTERN.test(mac)) {
      return { error: 'invalid_message' };
    }
    if (r.status !== 'showing') return { error: REMOTE_AUTH_FINAL.has(r.status) ? 'request_closed' : 'request_not_ready' };
    const agent = agents.get(r.deviceId);
    if (!agent) {
      setRemoteAuth(r, 'failed');
      return { error: 'device_offline' };
    }
    agent.send('agent:remote-auth', { requestId: r.id, phase: 'complete', publicKey, mac });
    setRemoteAuth(r, 'verifying');
    return { ok: true, request: presentRemoteAuth(r) };
  }

  function cancelRemoteAuth(userId, id) {
    const r = ownedRemoteAuth(userId, id);
    if (!r) return { error: 'not_found' };
    if (!REMOTE_AUTH_FINAL.has(r.status)) {
      agents.get(r.deviceId)?.send('agent:remote-auth', { requestId: r.id, phase: 'cancel' });
      setRemoteAuth(r, 'cancelled');
    }
    return { ok: true, request: presentRemoteAuth(r) };
  }

  function agentRemoteAuthUpdate(deviceId, { requestId, status }) {
    const r = remoteAuths.get(requestId);
    if (!r || r.deviceId !== deviceId) return;
    // "showing" só faz sentido antes de o celular enviar a chave.
    if (status === 'showing' && r.status !== 'pending') return;
    setRemoteAuth(r, status);
  }

  /* ---------- Manutenção ---------- */

  function sweep() {
    const t = now();
    db.prepare('DELETE FROM web_sessions WHERE expires_at <= ? OR last_seen_at <= ?').run(t, t - opts.sessionIdleMs);
    db.prepare('DELETE FROM pairing_codes WHERE expires_at <= ?').run(t - 60 * 60_000);
    const cutoff = t - opts.eventRetentionDays * 86_400_000;
    db.prepare('DELETE FROM events WHERE created_at <= ?').run(cutoff);
    db.prepare('DELETE FROM commands WHERE created_at <= ?').run(cutoff);
    // Comandos abertos de um processo anterior (reinício do servidor) não têm mais como ser confirmados.
    for (const c of db.prepare("SELECT id FROM commands WHERE status IN ('pending','sent','received') AND expires_at <= ?").all(t - 5_000)) {
      if (!commandTimers.has(c.id)) finishCommand(c.id, 'expired', 'no_ack');
    }
  }

  function close() {
    for (const timer of commandTimers.values()) clearTimeout(timer);
    commandTimers.clear();
    for (const r of remoteAuths.values()) clearTimeout(r.timer);
    remoteAuths.clear();
  }

  return {
    db,
    publish,
    onPublish(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    registrationOpen,
    setupRequired: () => userCount() === 0,
    register,
    login,
    authenticate,
    logout,
    listSessions,
    revokeSession,
    changePassword,
    createPairingCode,
    pairDevice,
    listDevices,
    getDevice,
    updateDevice,
    removeDevice,
    agentConnected,
    agentDisconnected,
    agentTelemetry,
    agentUnpair,
    agentState,
    isPaired: (deviceId) => Boolean(deviceRow(deviceId)),
    publicKeyFor: (deviceId) => deviceRow(deviceId)?.public_key ?? null,
    createCommand,
    getCommand,
    listCommands,
    agentCommandUpdate,
    startRemoteAuth,
    getRemoteAuth,
    completeRemoteAuth,
    cancelRemoteAuth,
    agentRemoteAuthUpdate,
    listEvents,
    recordEvent,
    summary(userId) {
      const devices = listDevices(userId);
      const count = (s) => devices.filter((d) => d.state === s).length;
      return {
        total: devices.length, online: count('online'), offline: count('offline') + count('unknown'), sleeping: count('sleeping'),
      };
    },
    sweep,
    close,
  };
}
