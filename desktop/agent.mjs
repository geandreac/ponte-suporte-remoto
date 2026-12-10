// Agente de gerenciamento: liga este computador a uma conta do painel Ponte.
//
// - Identidade própria (Ed25519), separada da do acesso sem supervisão. Chave privada cifrada pelo
//   cofre do sistema (safeStorage), como no cofre do acesso sem supervisão.
// - Vínculo só por iniciativa de quem está no computador (código gerado no painel).
// - Comandos: lista FECHADA (shared/power.js), cada ação liberada pela pessoa no próprio PC
//   (tudo desligado por padrão). Programas do sistema chamados por caminho absoluto e argumentos
//   fixos: nada recebido da rede vira linha de comando.
// - Proteção contra repetição: cada ID de comando é executado no máximo uma vez.
// - Telemetria leve (30 s), só se a pessoa permitir; sensores ausentes = null.

import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, readFile, rename, rm, statfs, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { validateAgentCommand, validateRemoteAuth } from '../shared/agent-protocol.js';
import { agentAuthPayload, agentPairPayload, deviceIdFromDigest } from '../shared/device-identity.js';
import { clampDelay, magicPacket, normalizeBroadcast, POWER_ACTIONS } from '../shared/power.js';

const FILE = 'agent.json';
export const AGENT_ACTIONS = POWER_ACTIONS.filter((a) => a !== 'wake');
export const DEFAULT_AGENT_SETTINGS = Object.freeze({
  allowedActions: [], wakeRelay: false, telemetry: false, shutdownDelay: 30,
});

/* ================= Identidade e ajustes ================= */

export class AgentStore {
  #dir;
  #protect;
  #unprotect;
  #state = null;

  constructor({ dir, protect = (s) => s, unprotect = (s) => s, protection = 'file' }) {
    this.#dir = dir;
    this.#protect = protect;
    this.#unprotect = unprotect;
    this.protection = protection;
  }

  get paired() {
    return Boolean(this.#state?.pairedAt);
  }

  get deviceId() {
    return this.#state?.deviceId ?? null;
  }

  get settings() {
    return { ...DEFAULT_AGENT_SETTINGS, ...this.#state?.settings };
  }

  get summary() {
    return {
      paired: this.paired,
      deviceId: this.deviceId,
      serverUrl: this.#state?.serverUrl ?? '',
      pairedAt: this.#state?.pairedAt ?? null,
      deviceName: this.#state?.deviceName ?? '',
      settings: this.settings,
      protection: this.protection,
    };
  }

  async load() {
    try {
      const raw = JSON.parse(await readFile(join(this.#dir, FILE), 'utf8'));
      if (raw?.v !== 1 || typeof raw.data !== 'string') throw new Error('formato');
      this.#state = JSON.parse(this.#unprotect(raw.data));
    } catch {
      this.#state = null;
    }
    return this.#state;
  }

  async #save() {
    await mkdir(this.#dir, { recursive: true });
    const tmp = join(this.#dir, `${FILE}.tmp`);
    await writeFile(tmp, JSON.stringify({ v: 1, data: this.#protect(JSON.stringify(this.#state)) }), { mode: 0o600 });
    await rename(tmp, join(this.#dir, FILE));
  }

  // Chave nova a cada vínculo: desvincular e vincular de novo gera outro ID (nada reaproveitado).
  async prepareKey(serverUrl) {
    if (this.paired) return this.#state;
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pub = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    this.#state = {
      v: 1,
      deviceId: deviceIdFromDigest(createHash('sha256').update(Buffer.from(pub, 'base64')).digest()),
      publicKey: pub,
      privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }),
      serverUrl,
      pairedAt: null,
      settings: { ...DEFAULT_AGENT_SETTINGS, ...this.#state?.settings },
    };
    return this.#state;
  }

  async markPaired({ deviceName, at = Date.now() }) {
    this.#state.pairedAt = at;
    this.#state.deviceName = String(deviceName ?? '').slice(0, 64);
    await this.#save();
  }

  async updateSettings(input) {
    const current = this.settings;
    const next = {
      allowedActions: Array.isArray(input.allowedActions)
        ? AGENT_ACTIONS.filter((a) => input.allowedActions.includes(a)) : current.allowedActions,
      wakeRelay: typeof input.wakeRelay === 'boolean' ? input.wakeRelay : current.wakeRelay,
      telemetry: typeof input.telemetry === 'boolean' ? input.telemetry : current.telemetry,
      shutdownDelay: Number.isInteger(input.shutdownDelay) ? clampDelay(input.shutdownDelay) : current.shutdownDelay,
    };
    this.#state = { ...(this.#state ?? { v: 1, pairedAt: null }), settings: next };
    if (this.paired) await this.#save();
    return next;
  }

  async unpair() {
    const settings = this.settings;
    this.#state = { v: 1, pairedAt: null, settings };
    await rm(join(this.#dir, FILE), { force: true });
  }

  sign(payload) {
    if (!this.#state?.privateKey) return null;
    return sign(null, Buffer.from(payload), createPrivateKey(this.#state.privateKey)).toString('base64');
  }

  get publicKey() {
    return this.#state?.publicKey ?? null;
  }

  // Capacidades anunciadas ao servidor: só o que a pessoa ligou aqui.
  capabilities() {
    const s = this.settings;
    return { power: [...s.allowedActions], wakeRelay: s.wakeRelay, telemetry: s.telemetry };
  }
}

/* ================= Ações de energia ================= */

// Programa e argumentos FIXOS para cada ação. `reason` nunca entra na linha de comando.
export function powerPlan(action, { platform = process.platform, delaySeconds = 30, systemRoot = process.env.SystemRoot || 'C:\\Windows' } = {}) {
  const delay = clampDelay(delaySeconds);
  if (platform === 'win32') {
    const sys = `${systemRoot}\\System32`;
    const comment = 'Ponte: solicitado pelo painel. Para cancelar, use o painel ou "shutdown /a".';
    switch (action) {
      case 'shutdown': return { file: `${sys}\\shutdown.exe`, args: ['/s', '/t', String(delay), '/c', comment] };
      case 'restart': return { file: `${sys}\\shutdown.exe`, args: ['/r', '/t', String(delay), '/c', comment] };
      case 'cancel_shutdown': return { file: `${sys}\\shutdown.exe`, args: ['/a'] };
      case 'lock': return { file: `${sys}\\rundll32.exe`, args: ['user32.dll,LockWorkStation'] };
      // SetSuspendState via .NET suspende (não hiberna, ao contrário do atalho do powrprof com hibernação ligada).
      case 'sleep': return {
        file: `${sys}\\WindowsPowerShell\\v1.0\\powershell.exe`,
        args: ['-NoProfile', '-NonInteractive', '-Command',
          'Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.Application]::SetSuspendState(\'Suspend\', $false, $false)'],
      };
      default: return null;
    }
  }
  if (platform === 'linux') {
    const minutes = delay === 0 ? 'now' : `+${Math.ceil(delay / 60)}`;
    switch (action) {
      case 'shutdown': return { file: '/usr/bin/systemctl', args: delay === 0 ? ['poweroff'] : [], via: { file: '/sbin/shutdown', args: ['-h', minutes] } };
      case 'restart': return { file: '/usr/bin/systemctl', args: delay === 0 ? ['reboot'] : [], via: { file: '/sbin/shutdown', args: ['-r', minutes] } };
      case 'cancel_shutdown': return { file: '/sbin/shutdown', args: ['-c'] };
      case 'sleep': return { file: '/usr/bin/systemctl', args: ['suspend'] };
      case 'lock': return { file: '/usr/bin/loginctl', args: ['lock-session'] };
      default: return null;
    }
  }
  if (platform === 'darwin') {
    switch (action) {
      case 'shutdown': return { file: '/usr/bin/osascript', args: ['-e', 'tell application "System Events" to shut down'], delay };
      case 'restart': return { file: '/usr/bin/osascript', args: ['-e', 'tell application "System Events" to restart'], delay };
      case 'sleep': return { file: '/usr/bin/pmset', args: ['sleepnow'] };
      case 'lock': return { file: '/usr/bin/pmset', args: ['displaysleepnow'] };
      default: return null;
    }
  }
  return null;
}

// Linux: com atraso usa "shutdown -h +N" (minutos, avisa os usuários logados); sem atraso, systemctl.
const resolvePlan = (plan) => (plan?.via && plan.args.length === 0 ? plan.via : plan);

export function sendMagicPacket({ mac, broadcast, createSocket, port = 9 }) {
  const target = normalizeBroadcast(broadcast);
  if (!target) return Promise.reject(new Error('invalid_broadcast'));
  const packet = magicPacket(mac);
  return new Promise((resolve, reject) => {
    const sock = createSocket('udp4');
    sock.once('error', (err) => {
      sock.close();
      reject(err);
    });
    sock.bind(() => {
      sock.setBroadcast(true);
      // Envia 3 vezes: UDP pode perder pacotes e não há confirmação.
      let left = 3;
      const fire = () => sock.send(packet, port, target, (err) => {
        if (err || --left === 0) {
          sock.close();
          return err ? reject(err) : resolve();
        }
        setTimeout(fire, 100);
      });
      fire();
    });
  });
}

/* ================= Telemetria ================= */

export function createMetricsCollector({ osModule = os, statfsFn = statfs, platform = process.platform } = {}) {
  let last = null;
  const snapshot = () => osModule.cpus().reduce((acc, c) => {
    const t = c.times;
    acc.idle += t.idle;
    acc.total += t.user + t.nice + t.sys + t.idle + t.irq;
    return acc;
  }, { idle: 0, total: 0 });

  return async function collect() {
    const now = snapshot();
    let cpuPercent = null;
    if (last && now.total > last.total) {
      cpuPercent = Math.round((1 - (now.idle - last.idle) / (now.total - last.total)) * 1000) / 10;
    }
    last = now;
    let diskTotal = null;
    let diskFree = null;
    try {
      const fsInfo = await statfsFn(platform === 'win32' ? `${process.env.SystemDrive || 'C:'}\\` : '/');
      diskTotal = fsInfo.blocks * fsInfo.bsize;
      diskFree = fsInfo.bavail * fsInfo.bsize;
    } catch {
      // indisponível
    }
    const memTotal = osModule.totalmem();
    return {
      cpuPercent,
      memTotal,
      memUsed: memTotal - osModule.freemem(),
      diskTotal,
      diskFree,
      uptimeSec: Math.round(osModule.uptime()),
      // Temperatura e rede não são expostas pelo sistema sem drivers/serviços extras: indisponíveis.
      cpuTempC: null,
      gpuTempC: null,
      netRxBps: null,
      netTxBps: null,
      osVersion: typeof osModule.version === 'function' ? `${osModule.version()} (${osModule.release()})`.slice(0, 64) : osModule.release(),
    };
  };
}

export function osLabel(platform = process.platform, release = os.release()) {
  if (platform === 'win32') {
    const build = Number(release.split('.')[2] ?? 0);
    return build >= 22000 ? 'Windows 11' : 'Windows 10';
  }
  if (platform === 'darwin') return 'macOS';
  if (platform === 'linux') return 'Linux';
  return platform;
}

/* ================= Conexão com o servidor ================= */

const BACKOFF_MS = [2_000, 5_000, 10_000, 30_000, 60_000];
const TELEMETRY_MS = 30_000;
const KEEPALIVE_MS = 4 * 60_000;

export class ManagementAgent {
  #store;
  #url;
  #deps;
  #ws = null;
  #attempt = 0;
  #stopped = true;
  #retry = null;
  #timers = [];
  #seen = new Set();
  #pairing = null; // { code, resolve }
  status = 'offline'; // offline | connecting | online | unpaired | error

  // deps: { execFile, createSocket, collectMetrics, onStatus, onCommand, onUnpaired, name, os, version, now, wait, WebSocketImpl,
  //         remoteAccess() -> { deviceId } | null, onRemoteAuth(msg, report) }
  constructor({ store, url, ...deps }) {
    this.#store = store;
    this.#url = url;
    this.#deps = {
      now: Date.now, wait: (ms) => new Promise((r) => setTimeout(r, ms)),
      onStatus() {}, onCommand() {}, onUnpaired() {}, remoteAccess: () => null, onRemoteAuth() {}, WebSocketImpl: WebSocket, ...deps,
    };
  }

  get url() {
    return this.#url;
  }

  #setStatus(status, detail = '') {
    this.status = status;
    this.#deps.onStatus(status, detail);
  }

  #send(type, data = {}) {
    if (this.#ws?.readyState === 1) this.#ws.send(JSON.stringify({ type, ...data }));
  }

  #capabilities() {
    return { ...this.#store.capabilities(), remote: this.#deps.remoteAccess() };
  }

  #identity() {
    return {
      name: this.#deps.name, os: this.#deps.os, agentVersion: this.#deps.version, capabilities: this.#capabilities(),
    };
  }

  // Vincula com o código do painel. Resolve com { ok, deviceName } ou { ok: false, error }.
  async pair(code) {
    await this.#store.prepareKey(this.#url);
    return new Promise((resolve) => {
      this.#pairing = { code: String(code).replace(/[\s-]/g, '').toUpperCase(), resolve };
      this.#stopped = false;
      this.#connect();
      setTimeout(() => this.#finishPairing({ ok: false, error: 'timeout' }), 20_000).unref?.();
    });
  }

  #finishPairing(result) {
    const p = this.#pairing;
    if (!p) return;
    this.#pairing = null;
    p.resolve(result);
    if (!result.ok) this.stop();
  }

  start() {
    if (!this.#store.paired) return;
    this.#stopped = false;
    this.#connect();
  }

  #connect() {
    clearTimeout(this.#retry);
    this.#ws?.removeAllListeners?.();
    this.#ws?.close();
    const ws = new this.#deps.WebSocketImpl(this.#url, { headers: { origin: 'ponte://app' } });
    this.#ws = ws;
    this.#setStatus('connecting');
    ws.on('error', () => {});
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      this.#onMessage(msg).catch(() => {});
    });
    ws.on('close', () => {
      this.#clearTimers();
      if (this.#ws !== ws) return;
      if (this.#pairing) return this.#finishPairing({ ok: false, error: 'connection_failed' });
      if (this.#stopped || this.status === 'unpaired') return;
      this.#setStatus('offline');
      const delay = BACKOFF_MS[Math.min(this.#attempt++, BACKOFF_MS.length - 1)];
      this.#retry = setTimeout(() => this.#connect(), delay);
      this.#retry.unref?.();
    });
  }

  async #onMessage(msg) {
    switch (msg.type) {
      case 'hello': {
        if (typeof msg.nonce !== 'string') return;
        const id = this.#store.deviceId;
        if (this.#pairing) {
          const { code } = this.#pairing;
          this.#send('agent:pair', {
            ...this.#identity(), deviceId: id, publicKey: this.#store.publicKey, code,
            signature: this.#store.sign(agentPairPayload(msg.nonce, id, code)),
          });
        } else {
          this.#send('agent:auth', { ...this.#identity(), deviceId: id, signature: this.#store.sign(agentAuthPayload(msg.nonce, id)) });
        }
        return;
      }
      case 'agent:paired':
        await this.#store.markPaired({ deviceName: msg.name, at: this.#deps.now() });
        this.#finishPairing({ ok: true, deviceName: msg.name });
        this.#ready();
        return;
      case 'agent:ready':
        this.#ready();
        return;
      case 'agent:unpaired':
        await this.#store.unpair();
        this.#setStatus('unpaired');
        this.#stopped = true;
        this.#ws?.close();
        this.#deps.onUnpaired();
        return;
      case 'agent:error':
        if (this.#pairing) this.#finishPairing({ ok: false, error: String(msg.code ?? 'error') });
        else if (msg.code === 'invalid_device') this.#setStatus('error', 'invalid_device');
        return;
      case 'agent:command':
        await this.handleCommand(msg);
        return;
      case 'agent:remote-auth': {
        // Autorizar um celular: quem decide é a pessoa neste computador (código na tela daqui).
        const parsed = validateRemoteAuth(msg);
        if (!parsed.ok) return;
        const { requestId } = parsed.value;
        await this.#deps.onRemoteAuth(parsed.value, (status) => this.#send('agent:remote-auth-update', { requestId, status }));
        return;
      }
      default:
    }
  }

  #ready() {
    this.#attempt = 0;
    this.#setStatus('online');
    this.#clearTimers();
    this.#timers.push(setInterval(() => this.#send('keepalive'), KEEPALIVE_MS));
    if (this.#store.settings.telemetry && this.#deps.collectMetrics) {
      const report = async () => this.#send('agent:telemetry', { metrics: await this.#deps.collectMetrics() });
      report().catch(() => {});
      this.#timers.push(setInterval(() => report().catch(() => {}), TELEMETRY_MS));
    }
    for (const t of this.#timers) t.unref?.();
  }

  #clearTimers() {
    for (const t of this.#timers) clearInterval(t);
    this.#timers = [];
  }

  // A pessoa mudou o que este computador permite: avisa o servidor na hora.
  refreshCapabilities() {
    if (this.status !== 'online') return;
    this.#send('agent:capabilities', { capabilities: this.#capabilities() });
    this.#ready();
  }

  reportState(state) {
    this.#send('agent:state', { state });
  }

  // Desvincular a partir do próprio computador: avisa o servidor (se conectado) e apaga a chave.
  async unpair() {
    if (this.status === 'online') this.#send('agent:unpair');
    await new Promise((r) => setTimeout(r, 200));
    this.stop();
    await this.#store.unpair();
    this.#setStatus('unpaired');
  }

  async handleCommand(raw) {
    const parsed = validateAgentCommand(raw);
    if (!parsed.ok) return;
    const cmd = parsed.value;
    const result = (ok, error = '') => this.#send('agent:command-update', { id: cmd.id, phase: 'result', ok, ...(error ? { error } : {}) });
    if (this.#seen.has(cmd.id)) return; // repetição: nunca executa duas vezes
    this.#seen.add(cmd.id);
    if (this.#seen.size > 500) this.#seen.delete(this.#seen.values().next().value);

    const settings = this.#store.settings;
    if (cmd.action === 'wake') {
      if (!settings.wakeRelay) return result(false, 'not_permitted');
      this.#send('agent:command-update', { id: cmd.id, phase: 'received' });
      try {
        await sendMagicPacket({ mac: cmd.mac, broadcast: cmd.broadcast, createSocket: this.#deps.createSocket });
        return result(true);
      } catch (err) {
        return result(false, err?.message === 'invalid_broadcast' || err?.message === 'invalid_mac' ? err.message : 'send_failed');
      }
    }
    if (!settings.allowedActions.includes(cmd.action)) return result(false, 'not_permitted');
    // O atraso definido aqui no PC é o mínimo: quem está no computador sempre tem tempo de ver o aviso.
    const plan = resolvePlan(powerPlan(cmd.action, { delaySeconds: Math.max(cmd.delaySeconds, settings.shutdownDelay) }));
    if (!plan) return result(false, 'unsupported');
    this.#send('agent:command-update', { id: cmd.id, phase: 'received' });
    this.#deps.onCommand(cmd);
    try {
      if (plan.delay) await this.#deps.wait(plan.delay * 1000);
      await new Promise((resolve, reject) => {
        this.#deps.execFile(plan.file, plan.args, { windowsHide: true, timeout: 15_000 }, (err) => (err ? reject(err) : resolve()));
      });
      if (cmd.action === 'shutdown' || cmd.action === 'restart') this.reportState('shutting_down');
      return result(true);
    } catch {
      return result(false, 'exec_failed');
    }
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#retry);
    this.#clearTimers();
    const ws = this.#ws;
    this.#ws = null;
    ws?.close();
    if (this.status !== 'unpaired') this.#setStatus('offline');
  }
}
