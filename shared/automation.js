// Automações do painel: ações de energia agendadas (ex.: desligar às 23:00 de segunda a sexta).
// Usado pelo servidor (validação e agenda) e pelo painel (validação no formulário e textos).
//
// Regras de segurança:
// - Só ações da lista fechada; o computador continua decidindo (ação liberada no PC, atraso mínimo
//   local, aviso visível e opção de cancelar).
// - Desligar/reiniciar agendados avisam com antecedência (AUTOMATION_DELAY_SECONDS).
// - Execução atrasada (servidor fora do ar no horário) é PULADA e registrada, nunca feita depois.

export const AUTOMATION_ACTIONS = ['shutdown', 'restart', 'sleep', 'lock', 'wake'];
export const AUTOMATION_LIMIT = 20; // por conta
export const AUTOMATION_DELAY_SECONDS = 120; // aviso antes de desligar/reiniciar agendados
export const MISSED_AFTER_MS = 10 * 60_000; // mais atrasado que isso: pula
export const WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DEVICE_ID = /^\d{9}$/;
const ok = (value) => ({ ok: true, value });
const fail = (error) => ({ ok: false, error });

export function validTimeZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(0);
    return true;
  } catch {
    return false;
  }
}

// [1, 2, 3, 4, 5] <-> 0b0111110 (bit 0 = domingo)
export const daysToMask = (days) => days.reduce((m, d) => m | (1 << d), 0);
export const maskToDays = (mask) => [0, 1, 2, 3, 4, 5, 6].filter((d) => mask & (1 << d));

const cleanName = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64) : '');

// Valida a criação (ou, com `partial`, só os campos enviados numa edição).
export function validateAutomation(input, { partial = false } = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  const has = (k) => !partial || Object.hasOwn(src, k);
  if (has('deviceId')) {
    if (partial) return fail('invalid_automation'); // trocar o computador = criar outra automação
    if (typeof src.deviceId !== 'string' || !DEVICE_ID.test(src.deviceId)) return fail('invalid_device');
    out.deviceId = src.deviceId;
  }
  if (has('action')) {
    if (!AUTOMATION_ACTIONS.includes(src.action)) return fail('invalid_action');
    out.action = src.action;
  }
  if (has('time')) {
    if (typeof src.time !== 'string' || !TIME.test(src.time)) return fail('invalid_time');
    out.time = src.time;
  }
  if (has('days')) {
    const days = Array.isArray(src.days) ? [...new Set(src.days)] : [];
    if (!days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) return fail('invalid_days');
    out.days = days.sort();
  }
  if (has('timezone')) {
    if (!validTimeZone(src.timezone)) return fail('invalid_timezone');
    out.timezone = src.timezone;
  }
  if (has('name')) out.name = cleanName(src.name);
  if (Object.hasOwn(src, 'enabled')) {
    if (typeof src.enabled !== 'boolean') return fail('invalid_automation');
    out.enabled = src.enabled;
  }
  if (partial && !Object.keys(out).length) return fail('invalid_automation');
  return ok(out);
}

/* ---------- Fuso horário sem bibliotecas (Intl) ---------- */

const partsCache = new Map();
function formatter(tz) {
  let f = partsCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    partsCache.set(tz, f);
  }
  return f;
}

// Data e hora "de parede" num fuso.
export function wallTime(ms, tz) {
  const p = Object.fromEntries(formatter(tz).formatToParts(ms).map((x) => [x.type, Number(x.value)]));
  return { y: p.year, m: p.month, d: p.day, h: p.hour, min: p.minute, s: p.second };
}

function offsetMs(ms, tz) {
  const w = wallTime(ms, tz);
  return Date.UTC(w.y, w.m - 1, w.d, w.h, w.min, w.s) - Math.floor(ms / 1000) * 1000;
}

// Horário local (no fuso) -> instante UTC. Num horário que não existe (início do horário de
// verão), cai no instante equivalente logo depois; num que se repete, usa a primeira vez.
export function localToUtc({ y, m, d, h, min }, tz) {
  const guess = Date.UTC(y, m - 1, d, h, min);
  const first = guess - offsetMs(guess - 12 * 3_600_000, tz);
  const second = guess - offsetMs(guess + 12 * 3_600_000, tz);
  const candidates = [first, second].sort((a, b) => a - b);
  for (const c of candidates) {
    const w = wallTime(c, tz);
    if (w.h === h && w.min === min && w.d === d) return c;
  }
  return guess - offsetMs(guess, tz);
}

// Próximo instante (UTC, ms) estritamente depois de `after`, ou null sem dias marcados.
export function nextRun({ time, days, timezone }, after) {
  const [h, min] = time.split(':').map(Number);
  const today = wallTime(after, timezone);
  for (let i = 0; i <= 7; i++) {
    const date = new Date(Date.UTC(today.y, today.m - 1, today.d + i));
    if (!days.includes(date.getUTCDay())) continue;
    const at = localToUtc({ y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate(), h, min }, timezone);
    if (at > after) return at;
  }
  return null;
}

// "Seg a sex", "Todos os dias", "Sáb e dom", "Seg, qua e sex".
export function describeDays(days) {
  // Ordem da semana começando na segunda (como no formulário).
  const order = [1, 2, 3, 4, 5, 6, 0];
  const set = order.filter((d) => days.includes(d));
  if (set.length === 7) return 'Todos os dias';
  if (set.join() === '6,0') return 'Sáb e dom';
  const cap = (t) => t[0].toUpperCase() + t.slice(1);
  // Dias seguidos (3 ou mais) viram intervalo: "Seg a sex", "Qua a dom".
  const first = order.indexOf(set[0]);
  if (set.length >= 3 && set.every((d, i) => order[first + i] === d)) return `${cap(WEEKDAYS[set[0]])} a ${WEEKDAYS[set.at(-1)]}`;
  const names = set.map((d) => WEEKDAYS[d]);
  return cap(names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} e ${names.at(-1)}`);
}
