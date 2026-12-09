// Automações: ações de energia agendadas. Cada execução vira um comando comum (server/platform.js,
// origem 'automation'), com o mesmo ciclo de vida, as mesmas recusas e as mesmas travas do PC.
//
// - Execução atrasada demais (servidor fora do ar no horário) é pulada e registrada, nunca feita
//   depois: ninguém quer o computador desligando horas mais tarde.
// - Cada execução usa uma chave de idempotência própria (automação + horário): mesmo que o
//   agendador rode duas vezes, sai um comando só.

import { randomUUID } from 'node:crypto';
import {
  AUTOMATION_DELAY_SECONDS, AUTOMATION_LIMIT, daysToMask, maskToDays, MISSED_AFTER_MS, nextRun, validateAutomation,
} from '../shared/automation.js';
import { ACTION_INFO } from '../shared/power.js';
import { transaction } from './db.js';

export function createAutomations({ db, platform, now = Date.now, audit = { log() {} } }) {
  const row = (userId, id) => (typeof id === 'string'
    ? db.prepare('SELECT * FROM automations WHERE id = ? AND user_id = ?').get(id, userId) : null);

  function present(r) {
    return {
      id: r.id,
      deviceId: r.device_id,
      name: r.name,
      action: r.action,
      time: r.time,
      days: maskToDays(r.days),
      timezone: r.timezone,
      enabled: r.enabled === 1,
      nextRunAt: r.enabled === 1 ? r.next_run_at : null,
      lastRunAt: r.last_run_at,
      lastCommandId: r.last_command_id,
      lastResult: r.last_result,
      createdAt: r.created_at,
    };
  }

  const publish = (userId, r) => platform.publish(userId, 'automation', present(r));

  function list(userId) {
    return db.prepare('SELECT * FROM automations WHERE user_id = ? ORDER BY time, created_at').all(userId).map(present);
  }

  function create(userId, input) {
    const parsed = validateAutomation(input);
    if (!parsed.ok) return { error: parsed.error };
    const a = parsed.value;
    if (!platform.getDevice(userId, a.deviceId)) return { error: 'not_found' };
    // Desligar/reiniciar agendados exigem confirmação explícita também na API.
    if (ACTION_INFO[a.action]?.destructive && input.confirm !== true) return { error: 'confirmation_required' };
    const t = now();
    const id = randomUUID();
    const created = transaction(db, () => {
      const { n } = db.prepare('SELECT COUNT(*) AS n FROM automations WHERE user_id = ?').get(userId);
      if (n >= AUTOMATION_LIMIT) return null;
      db.prepare(`INSERT INTO automations (id, user_id, device_id, name, action, time, days, timezone, enabled, next_run_at,
        created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`)
        .run(id, userId, a.deviceId, a.name, a.action, a.time, daysToMask(a.days), a.timezone, nextRun(a, t), t, t);
      return row(userId, id);
    });
    if (!created) return { error: 'too_many_automations' };
    platform.recordEvent(userId, 'automation_created', { deviceId: a.deviceId, automationId: id, name: a.name, action: a.action });
    audit.log('automation_created', { userId, deviceId: a.deviceId, automationId: id, action: a.action });
    publish(userId, created);
    return { ok: true, automation: present(created) };
  }

  function update(userId, id, input) {
    const current = row(userId, id);
    if (!current) return { error: 'not_found' };
    const parsed = validateAutomation(input, { partial: true });
    if (!parsed.ok) return { error: parsed.error };
    const c = present(current);
    const next = { ...c, ...parsed.value };
    // Passar a desligar/reiniciar também exige confirmação.
    if (parsed.value.action && ACTION_INFO[next.action]?.destructive && parsed.value.action !== c.action && input.confirm !== true) {
      return { error: 'confirmation_required' };
    }
    const t = now();
    db.prepare(`UPDATE automations SET name = ?, action = ?, time = ?, days = ?, timezone = ?, enabled = ?, next_run_at = ?,
      updated_at = ? WHERE id = ?`)
      .run(next.name, next.action, next.time, daysToMask(next.days), next.timezone, next.enabled ? 1 : 0,
        next.enabled ? nextRun(next, t) : null, t, id);
    const updated = row(userId, id);
    platform.recordEvent(userId, 'automation_updated', { deviceId: c.deviceId, automationId: id, name: next.name, enabled: next.enabled });
    publish(userId, updated);
    return { ok: true, automation: present(updated) };
  }

  function remove(userId, id) {
    const current = row(userId, id);
    if (!current) return { error: 'not_found' };
    db.prepare('DELETE FROM automations WHERE id = ?').run(id);
    platform.recordEvent(userId, 'automation_deleted', { deviceId: current.device_id, automationId: id, name: current.name });
    platform.publish(userId, 'automation-removed', { id });
    return { ok: true };
  }

  // Chamado periodicamente: executa o que venceu.
  function runDue() {
    const t = now();
    const due = db.prepare('SELECT * FROM automations WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?').all(t);
    for (const a of due) {
      const scheduledFor = a.next_run_at;
      const spec = present(a);
      const next = nextRun(spec, Math.max(t, scheduledFor));
      // Reserva a execução antes de agir: outro ciclo do agendador não pega a mesma.
      const claimed = db.prepare('UPDATE automations SET next_run_at = ?, last_run_at = ? WHERE id = ? AND next_run_at = ?')
        .run(next, t, a.id, scheduledFor);
      if (claimed.changes !== 1) continue;
      const detail = { deviceId: a.device_id, automationId: a.id, name: a.name, action: a.action, scheduledFor };
      if (t - scheduledFor > MISSED_AFTER_MS) {
        db.prepare("UPDATE automations SET last_result = 'missed', last_command_id = NULL WHERE id = ?").run(a.id);
        platform.recordEvent(a.user_id, 'automation_missed', detail);
        publish(a.user_id, row(a.user_id, a.id));
        continue;
      }
      const result = platform.createCommand(a.user_id, a.device_id, {
        action: a.action,
        idempotencyKey: `auto-${a.id.replaceAll('-', '').slice(0, 24)}-${scheduledFor}`,
        reason: a.name ? `Automação: ${a.name}` : 'Automação agendada',
        delaySeconds: AUTOMATION_DELAY_SECONDS,
        source: 'automation',
      });
      const cmd = result.command;
      const outcome = !cmd ? `rejected:${result.error ?? 'failed'}` : (cmd.status === 'rejected' ? `rejected:${cmd.error}` : 'sent');
      db.prepare('UPDATE automations SET last_result = ?, last_command_id = ? WHERE id = ?').run(outcome, cmd?.id ?? null, a.id);
      platform.recordEvent(a.user_id, 'automation_run', { ...detail, commandId: cmd?.id ?? null, result: outcome });
      audit.log('automation_run', { userId: a.user_id, automationId: a.id, commandId: cmd?.id, result: outcome });
      publish(a.user_id, row(a.user_id, a.id));
    }
  }

  return { list, create, update, remove, runDue };
}
