import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeAgentCapabilities, normalizeTelemetry, validateAgentCommand, validateAgentMessage } from '../shared/agent-protocol.js';
import { clampDelay, magicPacket, normalizeBroadcast, normalizeMac } from '../shared/power.js';
import { currentVersion, migrate, openDatabase } from '../server/db.js';
import { MIGRATIONS } from '../server/migrations.js';
import { hashPassword, verifyPassword } from '../server/passwords.js';
import { networkHint } from '../server/agent-hub.js';
import { deviceLabel, readCookie } from '../server/api.js';

test('MAC: aceita formatos comuns e recusa inválidos', () => {
  assert.equal(normalizeMac('aa-bb-cc-dd-ee-0f'), 'AA:BB:CC:DD:EE:0F');
  assert.equal(normalizeMac('AABBCCDDEE0F'), 'AA:BB:CC:DD:EE:0F');
  assert.equal(normalizeMac('aa:bb:cc:dd:ee:0f'), 'AA:BB:CC:DD:EE:0F');
  for (const bad of ['aa:bb-cc:dd:ee:0f', 'zz:bb:cc:dd:ee:0f', '00:00:00:00:00:00', 'FF:FF:FF:FF:FF:FF', '', null, 42]) {
    assert.equal(normalizeMac(bad), null, String(bad));
  }
});

test('Broadcast do Wake-on-LAN: só global ou redes privadas (não vira refletor para a internet)', () => {
  assert.equal(normalizeBroadcast(''), '255.255.255.255');
  assert.equal(normalizeBroadcast('192.168.0.255'), '192.168.0.255');
  assert.equal(normalizeBroadcast('10.1.255.255'), '10.1.255.255');
  assert.equal(normalizeBroadcast('172.16.0.255'), '172.16.0.255');
  for (const bad of ['8.8.8.8', '172.32.0.1', '192.169.0.255', '1.2.3', '256.1.1.1', 'example.com']) {
    assert.equal(normalizeBroadcast(bad), null, bad);
  }
});

test('Pacote mágico: 6×FF + MAC 16 vezes', () => {
  const p = magicPacket('01:23:45:67:89:AB');
  assert.equal(p.length, 102);
  assert.deepEqual([...p.slice(0, 6)], [255, 255, 255, 255, 255, 255]);
  for (let i = 0; i < 16; i++) assert.deepEqual([...p.slice(6 + i * 6, 12 + i * 6)], [1, 0x23, 0x45, 0x67, 0x89, 0xab]);
  assert.throws(() => magicPacket('nope'));
});

test('Atraso de desligamento limitado', () => {
  assert.equal(clampDelay(undefined), 30);
  assert.equal(clampDelay(-5), 0);
  assert.equal(clampDelay(99999), 600);
  assert.equal(clampDelay(1.5), 30);
});

test('Capacidades do agente: só ações conhecidas, tudo desligado por padrão', () => {
  assert.deepEqual(normalizeAgentCapabilities(undefined), { power: [], wakeRelay: false, telemetry: false, remote: null });
  assert.deepEqual(
    normalizeAgentCapabilities({ power: ['shutdown', 'rm -rf', 'wake', 'lock'], wakeRelay: 'yes', telemetry: true }),
    { power: ['shutdown', 'lock'], wakeRelay: false, telemetry: true, remote: null },
  );
  // Acesso remoto: só o ID público de 9 dígitos, nada mais passa.
  assert.deepEqual(normalizeAgentCapabilities({ remote: { deviceId: '123456789', key: 'x' } }).remote, { deviceId: '123456789' });
  assert.equal(normalizeAgentCapabilities({ remote: { deviceId: '12345' } }).remote, null);
  assert.equal(normalizeAgentCapabilities({ remote: true }).remote, null);
});

test('Telemetria: valores inválidos viram null (sensor indisponível), nunca inventados', () => {
  const t = normalizeTelemetry({ cpuPercent: 140, memTotal: 8e9, memUsed: -1, cpuTempC: 'quente', osVersion: 'Windows 11\u0000' });
  assert.equal(t.cpuPercent, null);
  assert.equal(t.memTotal, 8e9);
  assert.equal(t.memUsed, null);
  assert.equal(t.cpuTempC, null);
  assert.equal(t.gpuTempC, null);
  assert.equal(t.osVersion, 'Windows 11');
});

test('Mensagens do agente: validação estrita', () => {
  const id = '123456789';
  assert.equal(validateAgentMessage({ type: 'agent:auth', deviceId: id, signature: 'abc=' }).ok, true);
  assert.equal(validateAgentMessage({ type: 'agent:auth', deviceId: '12', signature: 'abc=' }).ok, false);
  assert.equal(validateAgentMessage({ type: 'agent:pair', deviceId: id, signature: 'a', publicKey: 'b', code: 'abcd-efgh' }).ok, true);
  assert.equal(validateAgentMessage({ type: 'agent:pair', deviceId: id, signature: 'a', publicKey: 'b', code: 'ABC0EFGH' }).ok, false);
  assert.equal(validateAgentMessage({ type: 'agent:state', state: 'exploding' }).ok, false);
  assert.equal(validateAgentMessage({ type: 'agent:command-update', id: 'x', phase: 'received' }).ok, false);
  const r = validateAgentMessage({
    type: 'agent:command-update', id: '9b2f8c1e-1d2a-4c3b-8a7f-0e1d2c3b4a59', phase: 'result', ok: false, error: 'Falhou; rm',
  });
  assert.equal(r.value.error, 'alhourm'); // só [a-z_]: nada de texto livre vindo do agente
  assert.equal(validateAgentMessage({ type: 'agent:shell', cmd: 'whoami' }).error, 'unknown_type');
});

test('Comando para o agente: ação fora da lista é recusada', () => {
  const id = '9b2f8c1e-1d2a-4c3b-8a7f-0e1d2c3b4a59';
  assert.equal(validateAgentCommand({ id, action: 'format_disk' }).ok, false);
  assert.deepEqual(validateAgentCommand({ id, action: 'shutdown', ttlMs: 999_999 }).value,
    { id, action: 'shutdown', ttlMs: 30_000, reason: '', delaySeconds: 30 });
});

test('Senha da conta: scrypt versionado, salt aleatório, verificação', async () => {
  const kdf = { N: 2 ** 10, r: 8, p: 1 };
  const a = await hashPassword('Correta-Senha-42', kdf);
  const b = await hashPassword('Correta-Senha-42', kdf);
  assert.match(a, /^scrypt\$1\$1024\$8\$1\$/);
  assert.notEqual(a, b);
  assert.equal(await verifyPassword('Correta-Senha-42', a), true);
  assert.equal(await verifyPassword('errada', a), false);
  assert.equal(await verifyPassword('x', 'md5$abc'), false);
});

test('Migrações: aplicam e revertem por completo', async () => {
  const db = await openDatabase(':memory:', { migrate: false });
  assert.equal(currentVersion(db), 0);
  assert.equal(migrate(db), MIGRATIONS.at(-1).version);
  const tables = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  assert.ok(tables().includes('devices'));
  assert.equal(migrate(db, 0), 0);
  assert.deepEqual(tables(), ['schema_migrations']);
  db.close();
});

test('Pseudônimo de rede: estável, mesmo /64 no IPv6, sem expor o IP', () => {
  const k = 'chave';
  assert.equal(networkHint('203.0.113.5', k), networkHint('::ffff:203.0.113.5', k));
  assert.notEqual(networkHint('203.0.113.5', k), networkHint('203.0.113.6', k));
  assert.equal(networkHint('2001:db8:1:2:aaaa::1', k), networkHint('2001:db8:1:2:bbbb::9', k));
  assert.ok(!networkHint('203.0.113.5', k).includes('203'));
});

test('Cookie e rótulo do navegador', () => {
  assert.equal(readCookie({ headers: { cookie: 'a=1; ponte_sid=abc%3D; b=2' } }, 'ponte_sid'), 'abc=');
  assert.equal(readCookie({ headers: {} }, 'ponte_sid'), null);
  assert.equal(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Version/18.0 Mobile Safari/604.1'), 'iPhone · Safari');
  assert.equal(deviceLabel('Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36 Edg/130.0'), 'Windows · Edge');
});
