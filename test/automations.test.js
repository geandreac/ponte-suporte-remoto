// Automações: regras de horário (fuso, horário de verão) e serviço com relógio controlado.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  describeDays, localToUtc, MISSED_AFTER_MS, nextRun, validateAutomation,
} from '../shared/automation.js';
import { createAutomations } from '../server/automations.js';
import { migrate, openDatabase } from '../server/db.js';
import { createPlatform } from '../server/platform.js';

const iso = (ms) => new Date(ms).toISOString();
const SP = 'America/Sao_Paulo';

test('validação: horário, dias, fuso e ação da lista; edição parcial não troca o computador', () => {
  const good = { deviceId: '123456789', action: 'shutdown', time: '23:00', days: [5, 1, 1], timezone: SP, name: ' Noite\u0000 ' };
  assert.deepEqual(validateAutomation(good).value, { deviceId: '123456789', action: 'shutdown', time: '23:00', days: [1, 5], timezone: SP, name: 'Noite' });
  assert.equal(validateAutomation({ ...good, time: '24:00' }).error, 'invalid_time');
  assert.equal(validateAutomation({ ...good, days: [] }).error, 'invalid_days');
  assert.equal(validateAutomation({ ...good, days: [7] }).error, 'invalid_days');
  assert.equal(validateAutomation({ ...good, timezone: 'Marte/Base' }).error, 'invalid_timezone');
  assert.equal(validateAutomation({ ...good, action: 'cancel_shutdown' }).error, 'invalid_action');
  assert.equal(validateAutomation({ ...good, action: 'rm -rf /' }).error, 'invalid_action');
  assert.deepEqual(validateAutomation({ enabled: false }, { partial: true }).value, { enabled: false });
  assert.equal(validateAutomation({ deviceId: '987654321' }, { partial: true }).error, 'invalid_automation');
  assert.equal(validateAutomation({}, { partial: true }).error, 'invalid_automation');
});

test('próxima execução no fuso da pessoa, pulando dias não marcados', () => {
  const weekdays = { time: '23:00', days: [1, 2, 3, 4, 5], timezone: SP };
  // Quarta 09:00 em São Paulo -> quarta 23:00 (02:00Z de quinta).
  assert.equal(iso(nextRun(weekdays, Date.parse('2026-12-09T12:00:00Z'))), '2026-12-10T02:00:00.000Z');
  // Sexta 23:30 -> segunda 23:00.
  assert.equal(iso(nextRun(weekdays, Date.parse('2026-12-12T02:30:00Z'))), '2026-12-15T02:00:00.000Z');
  // Exatamente no horário: a próxima é a seguinte (nunca roda duas vezes).
  assert.equal(iso(nextRun(weekdays, Date.parse('2026-12-10T02:00:00Z'))), '2026-12-11T02:00:00.000Z');
  assert.equal(describeDays([1, 2, 3, 4, 5]), 'Seg a sex');
  assert.equal(describeDays([5, 1, 3]), 'Seg, qua e sex');
  assert.equal(describeDays([0, 1, 2, 3, 4, 5, 6]), 'Todos os dias');
  assert.equal(describeDays([6, 1, 2, 3, 4, 5]), 'Seg a sáb');
  assert.equal(describeDays([3, 4, 5, 6, 0]), 'Qua a dom');
  assert.equal(describeDays([0, 6]), 'Sáb e dom');
  assert.equal(describeDays([0, 1]), 'Seg e dom');
});

test('horário de verão: hora inexistente vai para logo depois; hora repetida roda uma vez', () => {
  const NY = 'America/New_York';
  assert.equal(iso(localToUtc({ y: 2026, m: 3, d: 8, h: 2, min: 30 }, NY)), '2026-03-08T07:30:00.000Z'); // 03:30 EDT
  assert.equal(iso(localToUtc({ y: 2026, m: 11, d: 1, h: 1, min: 30 }, NY)), '2026-11-01T05:30:00.000Z'); // 1ª vez (EDT)
  const daily = { time: '01:30', days: [0, 1, 2, 3, 4, 5, 6], timezone: NY };
  const first = nextRun(daily, Date.parse('2026-11-01T04:00:00Z'));
  assert.equal(iso(first), '2026-11-01T05:30:00.000Z');
  assert.equal(iso(nextRun(daily, first)), '2026-11-02T06:30:00.000Z', 'não repete na segunda 01:30 do mesmo dia');
});

async function setup() {
  let t = Date.parse('2026-12-09T12:00:00Z'); // quarta, 09:00 em São Paulo
  const clock = { now: () => t, set: (ms) => { t = ms; } };
  const db = await openDatabase(':memory:');
  const platform = createPlatform({ db, now: clock.now, options: { registration: 'open' } });
  const automations = createAutomations({ db, platform, now: clock.now });
  const { user } = await platform.register({ email: 'ana@example.com', password: 'Girassol-Verde-2026!', name: 'Ana' });
  const { code } = platform.createPairingCode(user.id);
  const deviceId = '111222333';
  platform.pairDevice({ code, deviceId, publicKey: 'chave-de-teste', name: 'PC', os: 'Windows', agentVersion: '0.4.0', capabilities: {} });
  const sent = [];
  const agent = {
    send: (type, data) => sent.push({ type, ...data }), close() {}, os: 'Windows', agentVersion: '0.4.0',
    capabilities: { power: ['shutdown', 'lock'], wakeRelay: false, telemetry: false, remote: null },
  };
  return { db, platform, automations, user, deviceId, sent, agent, clock };
}

test('serviço: confirmação para desligar, limite por conta e isolamento entre contas', async () => {
  const { platform, automations, user, deviceId } = await setup();
  const base = { deviceId, action: 'shutdown', time: '23:00', days: [1, 2, 3, 4, 5], timezone: SP, name: 'Desligar à noite' };
  assert.equal(automations.create(user.id, base).error, 'confirmation_required');
  const { automation } = automations.create(user.id, { ...base, confirm: true });
  assert.equal(iso(automation.nextRunAt), '2026-12-10T02:00:00.000Z');
  assert.equal(automations.create(user.id, { ...base, deviceId: '999999999', confirm: true }).error, 'not_found');

  const { user: bob } = await platform.register({ email: 'bob@example.com', password: 'Girassol-Verde-2026!', name: 'Bob' });
  assert.equal(automations.create(bob.id, { ...base, confirm: true }).error, 'not_found', 'computador de outra conta');
  assert.equal(automations.update(bob.id, automation.id, { enabled: false }).error, 'not_found');
  assert.equal(automations.remove(bob.id, automation.id).error, 'not_found');
  assert.deepEqual(automations.list(bob.id), []);

  for (let i = 1; i < 20; i++) assert.equal(automations.create(user.id, { ...base, action: 'lock' }).ok, true);
  assert.equal(automations.create(user.id, { ...base, action: 'lock' }).error, 'too_many_automations');
  // Trocar para desligar numa edição também pede confirmação.
  const lockOne = automations.list(user.id).find((a) => a.action === 'lock');
  assert.equal(automations.update(user.id, lockOne.id, { action: 'restart' }).error, 'confirmation_required');
  assert.equal(automations.update(user.id, lockOne.id, { action: 'restart', confirm: true }).ok, true);
});

test('execução: vira comando comum (origem automação, aviso de 2 min) e só uma vez por horário', async () => {
  const { platform, automations, user, deviceId, sent, agent, clock } = await setup();
  platform.agentConnected(deviceId, agent);
  const { automation } = automations.create(user.id, {
    deviceId, action: 'shutdown', time: '23:00', days: [3], timezone: SP, name: 'Noite', confirm: true,
  });
  automations.runDue();
  assert.equal(sent.length, 0, 'antes do horário, nada');

  clock.set(automation.nextRunAt + 5_000);
  automations.runDue();
  automations.runDue(); // o agendador pode rodar de novo no mesmo ciclo
  const cmds = sent.filter((m) => m.type === 'agent:command');
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].action, 'shutdown');
  assert.equal(cmds[0].delaySeconds, 120);
  assert.equal(cmds[0].reason, 'Automação: Noite');
  const after = automations.list(user.id)[0];
  assert.equal(after.lastResult, 'sent');
  assert.equal(platform.getCommand(user.id, after.lastCommandId).source, 'automation');
  assert.equal(iso(after.nextRunAt), '2026-12-17T02:00:00.000Z', 'próxima quarta');
  assert.ok(platform.listEvents(user.id).some((e) => e.type === 'automation_run' && e.detail.commandId === after.lastCommandId));
});

test('execução: PC offline ou ação não liberada é registrada como recusada; atraso grande é pulado', async () => {
  const { platform, automations, user, deviceId, sent, agent, clock } = await setup();
  const { automation: a1 } = automations.create(user.id, { deviceId, action: 'sleep', time: '10:00', days: [3], timezone: SP, confirm: true });
  clock.set(a1.nextRunAt + 1000);
  automations.runDue();
  assert.equal(automations.list(user.id)[0].lastResult, 'rejected:device_offline');

  platform.agentConnected(deviceId, agent);
  automations.update(user.id, a1.id, { time: '11:00' });
  clock.set(automations.list(user.id)[0].nextRunAt + 1000);
  automations.runDue();
  assert.equal(automations.list(user.id)[0].lastResult, 'rejected:not_permitted_on_device', 'suspender não foi liberado no PC');

  // Servidor fora do ar no horário: não executa atrasado.
  automations.update(user.id, a1.id, { action: 'lock', time: '12:00' });
  const due = automations.list(user.id)[0].nextRunAt;
  clock.set(due + MISSED_AFTER_MS + 60_000);
  const before = sent.length;
  automations.runDue();
  assert.equal(sent.length, before);
  assert.equal(automations.list(user.id)[0].lastResult, 'missed');
  assert.ok(platform.listEvents(user.id).some((e) => e.type === 'automation_missed'));
});

test('pausar não executa; remover o computador apaga as automações dele; migração reversível', async () => {
  const { db, platform, automations, user, deviceId, sent, agent, clock } = await setup();
  platform.agentConnected(deviceId, agent);
  const { automation } = automations.create(user.id, { deviceId, action: 'lock', time: '10:00', days: [3], timezone: SP });
  automations.update(user.id, automation.id, { enabled: false });
  assert.equal(automations.list(user.id)[0].nextRunAt, null);
  clock.set(automation.nextRunAt + 1000);
  automations.runDue();
  assert.equal(sent.filter((m) => m.type === 'agent:command').length, 0);

  platform.removeDevice(user.id, deviceId);
  assert.deepEqual(automations.list(user.id), []);
  assert.equal(migrate(db, 1), 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'automations'").get().n, 0);
  assert.equal(migrate(db), 2);
});
