// Agente de gerenciamento (desktop/agent.mjs) contra o servidor real, com o sistema simulado:
// nenhum comando de energia é executado de verdade.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgentStore, createMetricsCollector, ManagementAgent, osLabel, powerPlan, sendMagicPacket } from '../desktop/agent.mjs';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { openDatabase } from '../server/db.js';

let app;
let db;
let url;
let dir;
let user;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ponte-agent-'));
  db = await openDatabase(':memory:');
  app = createApp({ ...loadConfig({}), port: 0, platform: { registration: 'open', commandTtlMs: 2_000 } }, { db, auditWrite: () => {} });
  const { port } = await app.listen();
  url = `ws://127.0.0.1:${port}/ws`;
  user = (await app.platform.register({ email: 'dona@example.com', password: 'Girassol-Verde-77!', name: 'Dona' })).user;
});

after(async () => {
  await app.close();
  db.close();
  await rm(dir, { recursive: true, force: true });
});

test('Plano de cada ação: programa por caminho absoluto, argumentos fixos', () => {
  const win = (a, d) => powerPlan(a, { platform: 'win32', delaySeconds: d, systemRoot: 'C:\\Windows' });
  assert.equal(win('shutdown', 45).file, 'C:\\Windows\\System32\\shutdown.exe');
  assert.deepEqual(win('shutdown', 45).args.slice(0, 3), ['/s', '/t', '45']);
  assert.deepEqual(win('restart', 9999).args.slice(0, 3), ['/r', '/t', '600']);
  assert.deepEqual(win('cancel_shutdown').args, ['/a']);
  assert.match(win('sleep').args.at(-1), /SetSuspendState\('Suspend'/);
  assert.equal(win('wake'), null);
  assert.equal(win('format'), null);
  assert.deepEqual(powerPlan('shutdown', { platform: 'linux', delaySeconds: 90 }).via, { file: '/sbin/shutdown', args: ['-h', '+2'] });
  assert.deepEqual(powerPlan('sleep', { platform: 'linux' }), { file: '/usr/bin/systemctl', args: ['suspend'] });
  assert.equal(osLabel('win32', '10.0.22631'), 'Windows 11');
  assert.equal(osLabel('win32', '10.0.19045'), 'Windows 10');
});

test('Métricas: CPU por diferença, disco e memória; temperatura indisponível', async () => {
  let idle = 100;
  const fakeOs = {
    cpus: () => [{ times: { user: 100, nice: 0, sys: 0, idle: (idle += 50), irq: 0 } }],
    totalmem: () => 8e9, freemem: () => 2e9, uptime: () => 3600.4, release: () => '6.1', version: () => 'Teste',
  };
  const collect = createMetricsCollector({ osModule: fakeOs, statfsFn: async () => ({ blocks: 100, bavail: 40, bsize: 4096 }), platform: 'linux' });
  const first = await collect();
  assert.equal(first.cpuPercent, null); // sem amostra anterior, não inventa valor
  fakeOs.cpus = () => [{ times: { user: 150, nice: 0, sys: 0, idle: (idle += 50), irq: 0 } }];
  const second = await collect();
  assert.equal(second.cpuPercent, 50);
  assert.equal(second.memUsed, 6e9);
  assert.equal(second.diskFree, 40 * 4096);
  assert.equal(second.uptimeSec, 3600);
  assert.equal(second.cpuTempC, null);
});

test('Pacote mágico: 3 envios em broadcast, destino só em rede privada', async () => {
  const sent = [];
  const createSocket = () => ({
    once() {}, bind(cb) { cb(); }, setBroadcast(v) { sent.push(['broadcast', v]); }, close() { sent.push(['close']); },
    send(buf, port, host, cb) { sent.push([buf.length, port, host]); cb(); },
  });
  await sendMagicPacket({ mac: 'AA:BB:CC:DD:EE:01', broadcast: '192.168.1.255', createSocket });
  assert.deepEqual(sent.filter((s) => s.length === 3), [[102, 9, '192.168.1.255'], [102, 9, '192.168.1.255'], [102, 9, '192.168.1.255']]);
  await assert.rejects(sendMagicPacket({ mac: 'AA:BB:CC:DD:EE:01', broadcast: '8.8.8.8', createSocket }), /invalid_broadcast/);
});

function makeAgent(store, extra = {}) {
  const calls = [];
  const statuses = [];
  const agent = new ManagementAgent({
    store,
    url,
    name: 'PC do escritório',
    os: 'Windows 11',
    version: '0.4.0',
    execFile: (file, args, opts, cb) => { calls.push({ file, args }); setImmediate(() => cb(null)); },
    createSocket: () => ({ once() {}, bind(cb) { cb(); }, setBroadcast() {}, close() {}, send(b, p, h, cb) { calls.push({ wol: h }); cb(); } }),
    collectMetrics: async () => ({ cpuPercent: 5, memTotal: 1, memUsed: 1 }),
    onStatus: (s) => statuses.push(s),
    wait: async () => {}, // no macOS o aviso de 120 s é esperado no próprio app; o teste não espera
    ...extra,
  });
  return { agent, calls, statuses };
}

let store;
let deviceId;

test('Vínculo pelo código do painel; chave guardada protegida; reconecta autenticado', async () => {
  store = new AgentStore({ dir, protect: (s) => `x:${Buffer.from(s).toString('base64')}`, unprotect: (s) => Buffer.from(s.slice(2), 'base64').toString(), protection: 'system' });
  await store.load();
  assert.equal(store.paired, false);
  const { agent } = makeAgent(store);
  assert.deepEqual(await agent.pair('ABCD-EFGH'), { ok: false, error: 'invalid_code' });

  const { code } = app.platform.createPairingCode(user.id);
  const { agent: a2, statuses } = makeAgent(store);
  const result = await a2.pair(code.toLowerCase());
  assert.equal(result.ok, true);
  assert.equal(result.deviceName, 'PC do escritório');
  assert.equal(store.paired, true);
  deviceId = store.deviceId;
  assert.ok(statuses.includes('online'));
  const file = await readFile(join(dir, 'agent.json'), 'utf8');
  assert.ok(!file.includes('PRIVATE KEY'), 'chave privada não fica em texto puro');
  a2.stop();
  await sleep(100);

  const reloaded = new AgentStore({ dir, unprotect: (s) => Buffer.from(s.slice(2), 'base64').toString() });
  await reloaded.load();
  assert.equal(reloaded.deviceId, deviceId);
  const { agent: a3, statuses: s3 } = makeAgent(reloaded);
  a3.start();
  await sleep(300);
  assert.equal(a3.status, 'online');
  assert.ok(s3.includes('online'));
  assert.equal(app.platform.getDevice(user.id, deviceId).state, 'online');
  a3.stop();
  await sleep(100);
});

test('Comandos: só o que a pessoa liberou no PC; atraso mínimo local; nunca executa duas vezes', async () => {
  const { agent, calls } = makeAgent(store);
  agent.start();
  await sleep(300);
  const send = (action, extra = {}) => app.platform.createCommand(user.id, deviceId, { action, idempotencyKey: `k${Math.random().toString(36).slice(2, 12)}`, ...extra });

  // Nada liberado: o servidor já recusa.
  assert.equal(send('shutdown').command.error, 'not_permitted_on_device');

  await store.updateSettings({ allowedActions: ['shutdown', 'lock'], shutdownDelay: 120, telemetry: true });
  agent.refreshCapabilities();
  await sleep(150);
  assert.equal(app.platform.getDevice(user.id, deviceId).telemetry.cpuPercent, 5);

  const created = send('shutdown', { delaySeconds: 10 }).command;
  await sleep(150);
  assert.equal(calls.length, 1);
  // Pedido de 10 s, mas o PC exige pelo menos 120 s de aviso.
  if (process.platform === 'win32') assert.deepEqual(calls[0].args.slice(0, 3), ['/s', '/t', '120']);
  if (process.platform === 'linux') assert.deepEqual(calls[0], { file: '/sbin/shutdown', args: ['-h', '+2'] });
  if (process.platform === 'darwin') assert.equal(calls[0].file, '/usr/bin/osascript');
  assert.equal(app.platform.getCommand(user.id, created.id).status, 'executed');

  // Mesmo comando de novo (repetição): ignorado.
  await agent.handleCommand({ id: created.id, action: 'shutdown', ttlMs: 30_000 });
  assert.equal(calls.length, 1);

  // Ação não liberada mesmo que o servidor peça (servidor comprometido, por exemplo).
  await agent.handleCommand({ id: '11111111-2222-4333-8444-555555555555', action: 'restart', ttlMs: 30_000 });
  assert.equal(calls.length, 1);
  await agent.handleCommand({ id: '11111111-2222-4333-8444-555555555556', action: 'rm -rf /', ttlMs: 30_000 });
  assert.equal(calls.length, 1);
  agent.stop();
  await sleep(100);
});

test('Celular: PC anuncia o acesso remoto e decide a autorização; servidor só repassa', async () => {
  let remote = null;
  const seen = [];
  const { agent } = makeAgent(store, {
    remoteAccess: () => remote,
    onRemoteAuth: async (msg, report) => {
      seen.push(msg);
      if (msg.phase === 'start') report('showing');
      if (msg.phase === 'complete') report('approved');
    },
  });
  agent.start();
  await sleep(300);
  assert.equal(app.platform.startRemoteAuth(user.id, deviceId, {}).error, 'remote_unavailable');

  remote = { deviceId: '987654321' };
  agent.refreshCapabilities();
  await sleep(150);
  assert.deepEqual(app.platform.getDevice(user.id, deviceId).capabilities.remote, { deviceId: '987654321' });

  const { request } = app.platform.startRemoteAuth(user.id, deviceId, { name: 'iPhone' });
  await sleep(150);
  assert.equal(app.platform.getRemoteAuth(user.id, request.id).request.status, 'showing');
  const done = app.platform.completeRemoteAuth(user.id, request.id, { publicKey: `${'A'.repeat(122)}==`, mac: `${'B'.repeat(43)}=` });
  assert.equal(done.request.status, 'verifying');
  await sleep(150);
  assert.equal(app.platform.getRemoteAuth(user.id, request.id).request.status, 'approved');
  assert.deepEqual(seen.map((m) => m.phase), ['start', 'complete']);
  assert.equal(seen[0].name, 'iPhone');

  agent.stop();
  await sleep(100);
});

test('Desvincular no PC: computador sai da conta e a chave é apagada', async () => {
  const { agent } = makeAgent(store);
  agent.start();
  await sleep(300);
  await agent.unpair();
  await sleep(100);
  assert.equal(store.paired, false);
  assert.equal(app.platform.getDevice(user.id, deviceId), null);
  assert.ok(app.platform.listEvents(user.id).some((e) => e.type === 'device_unpaired_locally'));
  await assert.rejects(readFile(join(dir, 'agent.json')));
});
