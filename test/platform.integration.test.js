// Plataforma de gerenciamento com servidor real: HTTP (API), WebSocket do agente e /live.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { openDatabase } from '../server/db.js';
import { deviceIdForPublicKey } from '../server/device-identity.js';
import { agentAuthPayload, agentPairPayload } from '../shared/device-identity.js';

let app;
let base;
let db;
const audit = [];
const PASSWORD = 'Margarida-Azul-2026!';

before(async () => {
  db = await openDatabase(':memory:');
  const config = {
    ...loadConfig({}),
    port: 0,
    platform: { registration: 'open', commandTtlMs: 400 },
    apiRateLimits: {},
  };
  app = createApp(config, { db, auditWrite: (l) => audit.push(JSON.parse(l)) });
  const { port } = await app.listen();
  base = `127.0.0.1:${port}`;
});

after(async () => {
  await app.close();
  db.close();
});

async function api(method, path, { cookie, body, origin = `http://${base}`, type = 'application/json' } = {}) {
  const headers = {};
  if (origin) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = type;
  const res = await fetch(`http://${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json();
  return { status: res.status, data, setCookie: res.headers.get('set-cookie') };
}

async function account(email, name = 'Pessoa') {
  const reg = await api('POST', '/api/auth/register', { body: { email, password: PASSWORD, name } });
  assert.equal(reg.status, 200, JSON.stringify(reg.data));
  const login = await api('POST', '/api/auth/login', { body: { email, password: PASSWORD } });
  assert.equal(login.status, 200);
  assert.match(login.setCookie, /^ponte_sid=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
  return { cookie: login.setCookie.split(';')[0], user: login.data.user };
}

// Conexão WebSocket com caixa de entrada e espera por tipo.
async function socket(path, headers) {
  const ws = new WebSocket(`ws://${base}${path}`, { headers });
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    inbox.push(msg);
    for (const w of [...waiters]) {
      if (w.match(msg)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(msg);
      }
    }
  });
  const closed = new Promise((resolve) => ws.on('close', (code) => resolve(code)));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return {
    ws,
    inbox,
    closed,
    send: (m) => ws.send(JSON.stringify(m)),
    next(match, ms = 3000) {
      const pred = typeof match === 'string' ? (m) => m.type === match : match;
      const found = inbox.find(pred);
      if (found) {
        inbox.splice(inbox.indexOf(found), 1);
        return Promise.resolve(found);
      }
      return new Promise((resolve, reject) => {
        const w = { match: pred, resolve: (m) => { clearTimeout(t); inbox.splice(inbox.indexOf(m), 1); resolve(m); } };
        const t = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error(`timeout: ${pred}`)); }, ms);
        waiters.push(w);
      });
    },
  };
}

function agentIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  return { publicKey: pub, privateKey, deviceId: deviceIdForPublicKey(pub) };
}
const signWith = (id, payload) => sign(null, Buffer.from(payload), id.privateKey).toString('base64');

const CAPS = { power: ['shutdown', 'restart', 'sleep', 'lock', 'cancel_shutdown'], wakeRelay: true, telemetry: true };

async function agentPair(id, code, { name = 'PC da sala', capabilities = CAPS } = {}) {
  const a = await socket('/ws', { origin: 'ponte://app' });
  const { nonce } = await a.next('hello');
  a.send({
    type: 'agent:pair', deviceId: id.deviceId, publicKey: id.publicKey, code, name, os: 'Windows 11',
    agentVersion: '0.4.0', capabilities, signature: signWith(id, agentPairPayload(nonce, id.deviceId, code.replace('-', ''))),
  });
  return a;
}

async function agentAuth(id, { capabilities = CAPS } = {}) {
  const a = await socket('/ws', { origin: 'ponte://app' });
  const { nonce } = await a.next('hello');
  a.send({
    type: 'agent:auth', deviceId: id.deviceId, os: 'Windows 11', agentVersion: '0.4.0', capabilities,
    signature: signWith(id, agentAuthPayload(nonce, id.deviceId)),
  });
  await a.next('agent:ready');
  return a;
}

const live = (cookie) => socket('/live', { origin: `http://${base}`, cookie });
const key = () => randomUUID().replaceAll('-', '');

let alice;
let bob;
const pc = agentIdentity();
const relay = agentIdentity();

test('Conta: cadastro, login com cookie seguro, sessão obrigatória', async () => {
  alice = await account('alice@example.com', 'Alice');
  bob = await account('bob@example.com', 'Bob');
  assert.equal((await api('GET', '/api/me')).status, 401);
  const me = await api('GET', '/api/me', { cookie: alice.cookie });
  assert.equal(me.data.user.email, 'alice@example.com');
  assert.equal(me.data.user.password_hash, undefined);
  assert.equal((await api('POST', '/api/auth/register', { body: { email: 'ALICE@example.com', password: PASSWORD, name: 'X' } })).data.error, 'email_taken');
  const weak = await api('POST', '/api/auth/register', { body: { email: 'c@example.com', password: '123', name: 'C' } });
  assert.equal(weak.data.error, 'weak_password');
  assert.ok(weak.data.problems.length > 0);
  assert.equal((await api('POST', '/api/auth/login', { body: { email: 'alice@example.com', password: 'errada-errada' } })).status, 401);
  assert.equal((await api('POST', '/api/auth/login', { body: { email: 'ninguem@example.com', password: PASSWORD } })).data.error, 'invalid_login');
  // Nenhum segredo no log de auditoria.
  assert.ok(!JSON.stringify(audit).includes(PASSWORD));
});

test('CSRF: mudanças exigem Origin do próprio site e corpo JSON', async () => {
  assert.equal((await api('POST', '/api/pairing-codes', { cookie: alice.cookie, body: {}, origin: null })).status, 403);
  assert.equal((await api('POST', '/api/pairing-codes', { cookie: alice.cookie, body: {}, origin: 'https://evil.example' })).status, 403);
  assert.equal((await api('POST', '/api/pairing-codes', { cookie: alice.cookie, body: {}, type: 'text/plain' })).status, 415);
});

test('Vínculo: código de uso único, assinatura obrigatória, computador aparece online', async () => {
  const { data } = await api('POST', '/api/pairing-codes', { cookie: alice.cookie, body: {} });
  assert.match(data.code, /^[2-9A-HJKMNP-Z]{8}$/);

  // Assinatura de outra chave: recusado.
  const impostor = agentIdentity();
  const bad = await socket('/ws', { origin: 'ponte://app' });
  const { nonce } = await bad.next('hello');
  bad.send({
    type: 'agent:pair', deviceId: pc.deviceId, publicKey: pc.publicKey, code: data.code, capabilities: CAPS,
    signature: signWith(impostor, agentPairPayload(nonce, pc.deviceId, data.code)),
  });
  assert.equal((await bad.next('agent:error')).code, 'invalid_device');
  bad.ws.close();

  const watcher = await live(alice.cookie);
  const snap = await watcher.next('snapshot');
  assert.deepEqual(snap.data.devices, []);

  const agent = await agentPair(pc, `${data.code.slice(0, 4)}-${data.code.slice(4)}`);
  assert.equal((await agent.next('agent:paired')).deviceId, pc.deviceId);
  const update = await watcher.next((m) => m.type === 'device' && m.data.id === pc.deviceId);
  assert.equal(update.data.state, 'online');
  assert.equal(update.data.os, 'Windows 11');
  watcher.ws.close();

  // Código já usado não vale de novo.
  const again = await agentPair(relay, data.code);
  assert.equal((await again.next('agent:error')).code, 'invalid_code');
  again.ws.close();
  agent.ws.close();
  await sleep(100);
  const { data: list } = await api('GET', '/api/devices', { cookie: alice.cookie });
  assert.equal(list.devices.length, 1);
  assert.equal(list.devices[0].state, 'offline');
});

test('Agente: só conecta com a chave vinculada e só fala o próprio protocolo', async () => {
  const a = await agentAuth(pc);
  a.send({ type: 'host:create', name: 'x' });
  assert.equal((await a.next('error')).code, 'not_allowed');
  a.ws.close();

  const stranger = agentIdentity();
  const s = await socket('/ws', { origin: 'ponte://app' });
  const { nonce } = await s.next('hello');
  s.send({ type: 'agent:auth', deviceId: stranger.deviceId, capabilities: CAPS, signature: signWith(stranger, agentAuthPayload(nonce, stranger.deviceId)) });
  await s.next('agent:unpaired');
  s.send({ type: 'agent:telemetry', metrics: {} });
  assert.equal((await s.next('agent:error')).code, 'not_authenticated');
  s.ws.close();
});

test('Telemetria: métricas chegam ao painel; inválidas viram "indisponível"', async () => {
  const a = await agentAuth(pc);
  a.send({ type: 'agent:telemetry', metrics: { cpuPercent: 12.5, memTotal: 16e9, memUsed: 6e9, uptimeSec: 3600, cpuTempC: 999 } });
  await sleep(100);
  const { data } = await api('GET', `/api/devices/${pc.deviceId}`, { cookie: alice.cookie });
  assert.equal(data.device.telemetry.cpuPercent, 12.5);
  assert.equal(data.device.telemetry.cpuTempC, null);
  a.ws.close();
  await sleep(50);
});

test('Desligar: confirmação obrigatória, ciclo enviado → recebido → executado → confirmado', async () => {
  const a = await agentAuth(pc);
  const watcher = await live(alice.cookie);
  await watcher.next('snapshot');
  const path = `/api/devices/${pc.deviceId}/commands`;

  const noConfirm = await api('POST', path, { cookie: alice.cookie, body: { action: 'shutdown', idempotencyKey: key() } });
  assert.equal(noConfirm.data.error, 'confirmation_required');
  assert.equal((await api('POST', path, { cookie: alice.cookie, body: { action: 'reboot_now', idempotencyKey: key() } })).data.error, 'invalid_action');

  const k = key();
  const created = await api('POST', path, { cookie: alice.cookie, body: { action: 'shutdown', idempotencyKey: k, confirm: true, delaySeconds: 60 } });
  assert.equal(created.data.command.status, 'sent');
  const cmd = await a.next('agent:command');
  assert.equal(cmd.action, 'shutdown');
  assert.equal(cmd.delaySeconds, 60);
  assert.equal(cmd.id, created.data.command.id);

  // Mesma chave de idempotência: mesmo comando, nada novo enviado ao agente.
  const repeat = await api('POST', path, { cookie: alice.cookie, body: { action: 'shutdown', idempotencyKey: k, confirm: true } });
  assert.equal(repeat.data.command.id, cmd.id);
  assert.equal(repeat.data.repeated, true);
  const conflict = await api('POST', path, { cookie: alice.cookie, body: { action: 'lock', idempotencyKey: k } });
  assert.equal(conflict.status, 409);

  a.send({ type: 'agent:command-update', id: cmd.id, phase: 'received' });
  await watcher.next((m) => m.type === 'command' && m.data.status === 'received');
  a.send({ type: 'agent:command-update', id: cmd.id, phase: 'result', ok: true });
  await watcher.next((m) => m.type === 'command' && m.data.status === 'executed');
  const shutting = await watcher.next((m) => m.type === 'device' && m.data.state === 'shutting_down');
  assert.equal(shutting.data.id, pc.deviceId);

  // Só o computador sumir confirma o desligamento.
  a.ws.close();
  const confirmed = await watcher.next((m) => m.type === 'command' && m.data.status === 'confirmed');
  assert.equal(confirmed.data.id, cmd.id);
  const off = await watcher.next((m) => m.type === 'device' && m.data.state === 'offline');
  assert.equal(off.data.id, pc.deviceId);
  watcher.ws.close();
});

test('Comandos: offline é recusado na hora (sem fila), sem confirmação do agente expira', async () => {
  const path = `/api/devices/${pc.deviceId}/commands`;
  const offline = await api('POST', path, { cookie: alice.cookie, body: { action: 'restart', idempotencyKey: key(), confirm: true } });
  assert.equal(offline.data.command.status, 'rejected');
  assert.equal(offline.data.command.error, 'device_offline');

  const a = await agentAuth(pc);
  const created = await api('POST', path, { cookie: alice.cookie, body: { action: 'lock', idempotencyKey: key() } });
  await a.next('agent:command');
  await sleep(600); // commandTtlMs = 400 no teste
  const { data } = await api('GET', `/api/commands/${created.data.command.id}`, { cookie: alice.cookie });
  assert.equal(data.command.status, 'expired');
  // Resposta atrasada não ressuscita o comando.
  a.send({ type: 'agent:command-update', id: created.data.command.id, phase: 'result', ok: true });
  await sleep(50);
  assert.equal((await api('GET', `/api/commands/${created.data.command.id}`, { cookie: alice.cookie })).data.command.status, 'expired');

  // Ação que o computador não liberou localmente: recusada.
  a.send({ type: 'agent:capabilities', capabilities: { power: ['lock'] } });
  await sleep(50);
  const notAllowed = await api('POST', path, { cookie: alice.cookie, body: { action: 'sleep', idempotencyKey: key(), confirm: true } });
  assert.equal(notAllowed.data.command.error, 'not_permitted_on_device');
  // Recusa do próprio agente.
  const lock = await api('POST', path, { cookie: alice.cookie, body: { action: 'lock', idempotencyKey: key() } });
  const sent = await a.next('agent:command');
  a.send({ type: 'agent:command-update', id: sent.id, phase: 'result', ok: false, error: 'not_permitted' });
  await sleep(50);
  const rejected = (await api('GET', `/api/commands/${lock.data.command.id}`, { cookie: alice.cookie })).data.command;
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.error, 'not_permitted');
  a.ws.close();
  await sleep(50);
});

test('Wake-on-LAN: outro computador da mesma rede envia o pacote; confirmado quando o PC volta', async () => {
  const path = `/api/devices/${pc.deviceId}/commands`;
  assert.equal((await api('POST', path, { cookie: alice.cookie, body: { action: 'wake', idempotencyKey: key() } })).data.command.error, 'wol_not_configured');
  const bad = await api('PATCH', `/api/devices/${pc.deviceId}`, { cookie: alice.cookie, body: { macAddress: 'xx', wolEnabled: true } });
  assert.equal(bad.data.error, 'invalid_mac');
  assert.equal((await api('PATCH', `/api/devices/${pc.deviceId}`, { cookie: alice.cookie, body: { broadcastAddress: '8.8.8.8' } })).data.error, 'invalid_broadcast');
  const set = await api('PATCH', `/api/devices/${pc.deviceId}`, {
    cookie: alice.cookie, body: { macAddress: 'aa-bb-cc-dd-ee-01', broadcastAddress: '192.168.0.255', wolEnabled: true },
  });
  assert.deepEqual(set.data.device.network, { macAddress: 'AA:BB:CC:DD:EE:01', broadcastAddress: '192.168.0.255', wolEnabled: true });
  assert.equal((await api('POST', path, { cookie: alice.cookie, body: { action: 'wake', idempotencyKey: key() } })).data.command.error, 'no_relay');

  const { data: code } = await api('POST', '/api/pairing-codes', { cookie: alice.cookie, body: {} });
  const r = await agentPair(relay, code.code, { name: 'Notebook' });
  await r.next('agent:paired');
  const created = await api('POST', path, { cookie: alice.cookie, body: { action: 'wake', idempotencyKey: key() } });
  assert.equal(created.data.command.status, 'sent');
  const cmd = await r.next('agent:command');
  assert.deepEqual({ action: cmd.action, mac: cmd.mac, broadcast: cmd.broadcast }, { action: 'wake', mac: 'AA:BB:CC:DD:EE:01', broadcast: '192.168.0.255' });
  r.send({ type: 'agent:command-update', id: cmd.id, phase: 'result', ok: true });
  await sleep(50);
  assert.equal((await api('GET', `/api/devices/${pc.deviceId}`, { cookie: alice.cookie })).data.device.state, 'starting');
  const a = await agentAuth(pc);
  await sleep(50);
  assert.equal((await api('GET', `/api/commands/${cmd.id}`, { cookie: alice.cookie })).data.command.status, 'confirmed');
  a.ws.close();
  r.ws.close();
  await sleep(50);
});

test('Isolamento: um usuário não vê nem controla computadores de outro', async () => {
  const a = await agentAuth(pc);
  const bobLive = await live(bob.cookie);
  assert.deepEqual((await bobLive.next('snapshot')).data.devices, []);
  assert.equal((await api('GET', `/api/devices/${pc.deviceId}`, { cookie: bob.cookie })).status, 404);
  assert.equal((await api('PATCH', `/api/devices/${pc.deviceId}`, { cookie: bob.cookie, body: { name: 'meu' } })).status, 404);
  assert.equal((await api('DELETE', `/api/devices/${pc.deviceId}`, { cookie: bob.cookie })).status, 404);
  assert.equal((await api('POST', `/api/devices/${pc.deviceId}/commands`, {
    cookie: bob.cookie, body: { action: 'lock', idempotencyKey: key() },
  })).status, 404);
  const { data: aliceEvents } = await api('GET', '/api/events', { cookie: alice.cookie });
  const anyId = aliceEvents.events.find((e) => e.detail.commandId)?.detail.commandId;
  assert.equal((await api('GET', `/api/commands/${anyId}`, { cookie: bob.cookie })).status, 404);
  assert.deepEqual((await api('GET', '/api/events', { cookie: bob.cookie })).data.events.filter((e) => e.deviceId), []);

  // Bob tenta vincular o computador da Alice com um código dele: recusado.
  const { data: code } = await api('POST', '/api/pairing-codes', { cookie: bob.cookie, body: {} });
  const steal = await agentPair(pc, code.code);
  assert.equal((await steal.next('agent:error')).code, 'device_owned');
  steal.ws.close();
  await sleep(100);
  assert.equal(bobLive.inbox.filter((m) => m.type !== 'event' || m.data.deviceId).length, 0);
  bobLive.ws.close();
  a.ws.close();
  await sleep(50);
});

test('Automações: confirmação, validação, isolamento e aviso ao vivo', async () => {
  const aliceLive = await live(alice.cookie);
  await aliceLive.next('snapshot');
  const body = { deviceId: pc.deviceId, name: 'Desligar à noite', action: 'shutdown', time: '23:00', days: [1, 2, 3, 4, 5], timezone: 'America/Sao_Paulo' };
  assert.equal((await api('POST', '/api/automations', { cookie: alice.cookie, body })).data.error, 'confirmation_required');
  assert.equal((await api('POST', '/api/automations', { cookie: alice.cookie, body: { ...body, time: '7h', confirm: true } })).status, 400);
  assert.equal((await api('POST', '/api/automations', { cookie: alice.cookie, body: { ...body, action: 'format_disk', confirm: true } })).status, 400);
  const created = await api('POST', '/api/automations', { cookie: alice.cookie, body: { ...body, confirm: true } });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const { automation } = created.data;
  assert.equal(automation.enabled, true);
  assert.ok(automation.nextRunAt > Date.now());
  assert.equal((await aliceLive.next('automation')).data.id, automation.id);

  // Bob não vê, não cria no PC da Alice, não edita nem apaga.
  assert.deepEqual((await api('GET', '/api/automations', { cookie: bob.cookie })).data.automations, []);
  assert.equal((await api('POST', '/api/automations', { cookie: bob.cookie, body: { ...body, confirm: true } })).status, 404);
  assert.equal((await api('PATCH', `/api/automations/${automation.id}`, { cookie: bob.cookie, body: { enabled: false } })).status, 404);
  assert.equal((await api('DELETE', `/api/automations/${automation.id}`, { cookie: bob.cookie })).status, 404);

  const paused = await api('PATCH', `/api/automations/${automation.id}`, { cookie: alice.cookie, body: { enabled: false } });
  assert.equal(paused.data.automation.enabled, false);
  assert.equal(paused.data.automation.nextRunAt, null);
  assert.equal((await api('DELETE', `/api/automations/${automation.id}`, { cookie: alice.cookie })).status, 200);
  assert.equal((await aliceLive.next('automation-removed')).data.id, automation.id);
  assert.deepEqual((await api('GET', '/api/automations', { cookie: alice.cookie })).data.automations, []);
  const types = (await api('GET', '/api/events', { cookie: alice.cookie })).data.events.map((e) => e.type);
  assert.ok(types.includes('automation_created') && types.includes('automation_deleted'));
  aliceLive.ws.close();
});

test('Autorizar celular: código só na tela do PC; servidor repassa e não consegue trocar a chave', async () => {
  // Sem acesso sem supervisão no PC: indisponível.
  let a = await agentAuth(pc);
  assert.equal((await api('POST', `/api/devices/${pc.deviceId}/remote-auth`, { cookie: alice.cookie, body: {} })).data.error, 'remote_unavailable');
  a.ws.close();
  await sleep(50);

  a = await agentAuth(pc, { capabilities: { ...CAPS, remote: { deviceId: '123456789' } } });
  const aliceLive = await live(alice.cookie);
  await aliceLive.next('snapshot');
  const { data: dev } = await api('GET', `/api/devices/${pc.deviceId}`, { cookie: alice.cookie });
  assert.deepEqual(dev.device.capabilities.remote, { deviceId: '123456789' });
  // Outro usuário não pede nada para o PC da Alice.
  assert.equal((await api('POST', `/api/devices/${pc.deviceId}/remote-auth`, { cookie: bob.cookie, body: {} })).status, 404);

  const start = await api('POST', `/api/devices/${pc.deviceId}/remote-auth`, { cookie: alice.cookie, body: { name: 'iPhone <b>' } });
  assert.equal(start.status, 200, JSON.stringify(start.data));
  const { request } = start.data;
  assert.equal(request.status, 'pending');
  assert.equal(request.remoteDeviceId, '123456789');
  const toAgent = await a.next('agent:remote-auth');
  assert.equal(toAgent.phase, 'start');
  assert.equal(toAgent.name, 'iPhone <b>', 'nome vai como texto (a interface nunca o interpreta como HTML)');
  assert.equal('code' in toAgent, false, 'o servidor nunca conhece o código');

  // Antes de o PC mostrar o código, não dá para concluir.
  const spki = `${'A'.repeat(122)}==`;
  const mac = `${'B'.repeat(43)}=`;
  assert.equal((await api('POST', `/api/remote-auth/${request.id}/complete`, { cookie: alice.cookie, body: { publicKey: spki, mac } })).status, 409);
  a.send({ type: 'agent:remote-auth-update', requestId: request.id, status: 'showing' });
  assert.equal((await aliceLive.next((m) => m.type === 'remote-auth')).data.status, 'showing');
  assert.equal((await api('GET', `/api/remote-auth/${request.id}`, { cookie: bob.cookie })).status, 404);
  assert.equal((await api('POST', `/api/remote-auth/${request.id}/complete`, { cookie: alice.cookie, body: { publicKey: 'x', mac } })).status, 400);

  const done = await api('POST', `/api/remote-auth/${request.id}/complete`, { cookie: alice.cookie, body: { publicKey: spki, mac } });
  assert.equal(done.data.request.status, 'verifying');
  const complete = await a.next((m) => m.type === 'agent:remote-auth' && m.phase === 'complete');
  assert.deepEqual([complete.publicKey, complete.mac], [spki, mac]);
  a.send({ type: 'agent:remote-auth-update', requestId: request.id, status: 'approved' });
  assert.equal((await aliceLive.next((m) => m.type === 'remote-auth' && m.data.status === 'approved')).data.id, request.id);
  // Final: não muda mais (um PC modificado não "desaprova" para confundir o celular).
  a.send({ type: 'agent:remote-auth-update', requestId: request.id, status: 'cancelled' });
  await sleep(50);
  assert.equal((await api('GET', `/api/remote-auth/${request.id}`, { cookie: alice.cookie })).data.request.status, 'approved');
  const { data: hist } = await api('GET', `/api/events?deviceId=${pc.deviceId}`, { cookie: alice.cookie });
  assert.ok(hist.events.some((e) => e.type === 'remote_key_authorized'));

  // Novo pedido cancela o anterior em aberto; cancelar avisa o PC.
  const r1 = (await api('POST', `/api/devices/${pc.deviceId}/remote-auth`, { cookie: alice.cookie, body: {} })).data.request;
  await a.next((m) => m.type === 'agent:remote-auth' && m.requestId === r1.id);
  const r2 = (await api('POST', `/api/devices/${pc.deviceId}/remote-auth`, { cookie: alice.cookie, body: {} })).data.request;
  assert.equal((await a.next((m) => m.type === 'agent:remote-auth' && m.requestId === r1.id)).phase, 'cancel');
  assert.equal((await api('GET', `/api/remote-auth/${r1.id}`, { cookie: alice.cookie })).data.request.status, 'cancelled');
  assert.equal((await api('DELETE', `/api/remote-auth/${r2.id}`, { cookie: alice.cookie })).data.request.status, 'cancelled');
  assert.equal((await a.next((m) => m.type === 'agent:remote-auth' && m.requestId === r2.id && m.phase === 'cancel')).phase, 'cancel');
  assert.ok(!JSON.stringify(audit).includes(spki), 'chave não vai para o log');

  aliceLive.ws.close();
  a.ws.close();
  await sleep(50);
});

test('Histórico: registra vínculo, comandos e mudanças de estado', async () => {
  const { data } = await api('GET', '/api/events?limit=200', { cookie: alice.cookie });
  const types = new Set(data.events.map((e) => e.type));
  for (const t of ['account_created', 'login', 'device_paired', 'device_online', 'device_offline', 'command_confirmed', 'command_expired', 'command_rejected']) {
    assert.ok(types.has(t), t);
  }
  const page = await api('GET', `/api/events?limit=2&before=${data.events[1].id}`, { cookie: alice.cookie });
  assert.ok(page.data.events.every((e) => e.id < data.events[1].id));
});

test('Remover computador: agente é avisado e desconectado na hora', async () => {
  const a = await agentAuth(relay);
  const removed = await api('DELETE', `/api/devices/${relay.deviceId}`, { cookie: alice.cookie });
  assert.equal(removed.status, 200);
  await a.next('agent:unpaired');
  assert.equal(await a.closed, 4003);
  const again = await socket('/ws', { origin: 'ponte://app' });
  const { nonce } = await again.next('hello');
  again.send({ type: 'agent:auth', deviceId: relay.deviceId, capabilities: CAPS, signature: signWith(relay, agentAuthPayload(nonce, relay.deviceId)) });
  await again.next('agent:unpaired');
  again.ws.close();
});

test('Sessões: listar, revogar outro navegador, sair', async () => {
  const second = await api('POST', '/api/auth/login', { body: { email: 'alice@example.com', password: PASSWORD } });
  const secondCookie = second.setCookie.split(';')[0];
  const watcher = await live(secondCookie);
  await watcher.next('snapshot');
  const { data } = await api('GET', '/api/sessions', { cookie: alice.cookie });
  assert.ok(data.sessions.length >= 2);
  const other = data.sessions.find((s) => !s.current);
  assert.equal((await api('DELETE', `/api/sessions/${other.id}`, { cookie: alice.cookie })).status, 200);
  await watcher.next('signed-out');
  assert.equal(await watcher.closed, 4401);
  assert.equal((await api('GET', '/api/me', { cookie: secondCookie })).status, 401);

  const out = await api('POST', '/api/auth/logout', { cookie: alice.cookie, body: {} });
  assert.match(out.setCookie, /Max-Age=0/);
  assert.equal((await api('GET', '/api/me', { cookie: alice.cookie })).status, 401);
  // /live recusa sem sessão.
  await assert.rejects(live(alice.cookie));
});

test('Cadastro "first-user": só o primeiro usuário pode se cadastrar', async () => {
  const { createPlatform } = await import('../server/platform.js');
  const db2 = await openDatabase(':memory:');
  const p = createPlatform({ db: db2, options: { registration: 'first-user' } });
  assert.equal((await p.register({ email: 'dono@example.com', password: PASSWORD, name: 'Dono' })).ok, true);
  assert.equal((await p.register({ email: 'outro@example.com', password: PASSWORD, name: 'Outro' })).error, 'registration_closed');
  db2.close();
});

test('painel: /console sem barra redireciona para /console/ (link digitado no celular)', async () => {
  const res = await fetch(`http://${base}/console`, { redirect: 'manual' });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), '/console/');
  assert.equal((await fetch(`http://${base}/console/`)).status, 200);
});
