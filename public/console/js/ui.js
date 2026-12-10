// Componentes do painel. Todo texto externo entra via textContent (nunca innerHTML).

import { ACTION, bytes, COMMAND_ERROR, COMMAND_STATUS, duration, formatId, relative, STATE } from './format.js';

export const $ = (id) => document.getElementById(id);

export function h(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k in node && typeof v !== 'string') node[k] = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of [].concat(children)) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

export function icon(name, cls = 'icon') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${name}`);
  svg.append(use);
  return svg;
}

export function button(label, { variant = '', iconName, onClick, type = 'button', ...rest } = {}) {
  return h('button', { type, class: `btn ${variant}`.trim(), onClick, ...rest }, [iconName ? icon(iconName) : null, label]);
}

export function iconButton(name, label, onClick, rest = {}) {
  return h('button', { type: 'button', class: 'icon-btn', 'aria-label': label, title: label, onClick, ...rest }, icon(name));
}

// Estado de carregamento: bloqueia o botão, anuncia e troca o texto se pedido.
export function setBusy(btn, busy, text) {
  if (!btn) return;
  btn.setAttribute('aria-busy', String(busy));
  btn.disabled = busy;
  if (busy && text) {
    btn.dataset.label = btn.lastChild?.textContent ?? '';
    btn.lastChild.textContent = text;
  } else if (!busy && btn.dataset.label) {
    btn.lastChild.textContent = btn.dataset.label;
    delete btn.dataset.label;
  }
}

export function statusBadge(state) {
  const s = STATE[state] ?? STATE.unknown;
  return h('span', { class: 'badge', dataset: { tone: s.tone, pulse: String(Boolean(s.pulse)) } }, [h('span', { class: 'dot', 'aria-hidden': 'true' }), s.label]);
}

export function progress(value, label) {
  const bar = h('div', { class: 'progress', role: 'progressbar', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': '100' });
  const fill = h('span');
  if (value !== null && value !== undefined) {
    bar.setAttribute('aria-valuenow', String(Math.round(value)));
    fill.style.setProperty('--value', String(Math.min(100, Math.max(0, value)) / 100));
    bar.dataset.level = value >= 90 ? 'critical' : value >= 75 ? 'high' : 'ok';
  }
  bar.append(fill);
  return bar;
}

// Métrica: valor ausente aparece como "indisponível", nunca como zero.
function metric(label, value, { percent = null } = {}) {
  return h('div', {}, [
    h('div', { class: 'metric-label' }, [h('span', { text: label }), value === null
      ? h('span', { class: 'metric-na', text: 'indisponível' })
      : h('span', { class: 'metric-value', text: value })]),
    percent !== null ? progress(percent, label) : null,
  ]);
}

export function metrics(device) {
  const t = device.telemetry;
  if (!t) {
    const why = device.agentConnected
      ? 'O computador não está enviando métricas (opção desligada nos Ajustes dele).'
      : 'Métricas aparecem quando o computador está online.';
    return h('p', { class: 'caption', text: why });
  }
  const mem = t.memTotal && t.memUsed !== null ? (t.memUsed / t.memTotal) * 100 : null;
  const disk = t.diskTotal && t.diskFree !== null ? ((t.diskTotal - t.diskFree) / t.diskTotal) * 100 : null;
  return h('div', { class: 'metrics' }, [
    metric('CPU', t.cpuPercent === null ? null : `${Math.round(t.cpuPercent)}%`, { percent: t.cpuPercent }),
    metric('Memória', mem === null ? null : `${bytes(t.memUsed)} de ${bytes(t.memTotal)}`, { percent: mem }),
    metric('Disco', disk === null ? null : `${bytes(t.diskFree)} livres`, { percent: disk }),
    metric('Ligado há', duration(t.uptimeSec)),
    metric('Temp. CPU', t.cpuTempC === null ? null : `${Math.round(t.cpuTempC)} °C`),
    metric('Temp. GPU', t.gpuTempC === null ? null : `${Math.round(t.gpuTempC)} °C`),
  ]);
}

export function deviceHeader(device, { link = false } = {}) {
  const lastSeen = device.agentConnected ? 'Conectado agora' : `Visto ${relative(device.lastSeenAt)}`;
  const head = h('div', { class: 'device-head' }, [
    h('span', { class: 'device-icon', dataset: { state: device.state } }, icon('i-monitor')),
    h('span', { class: 'device-title' }, [
      h('strong', { text: device.name }),
      h('span', { class: 'device-meta', text: [device.os || 'Sistema desconhecido', lastSeen].join(' · ') }),
    ]),
    statusBadge(device.state),
    link ? icon('i-chevron', 'icon chev') : null,
  ]);
  return head;
}

// Linha do tempo de um comando: enviado → recebido → executado → confirmado.
export function commandProgress(cmd) {
  const order = ['sent', 'received', 'executed', 'confirmed'];
  const labels = ['Enviado', 'Recebido', 'Executado', 'Confirmado'];
  const reached = { pending: -1, sent: 0, received: 1, executed: 2, confirmed: 3 };
  const failed = ['failed', 'rejected', 'expired'].includes(cmd.status);
  let idx = reached[cmd.status] ?? -1;
  if (failed) idx = cmd.executedAt ? 2 : cmd.receivedAt ? 1 : cmd.sentAt ? 0 : -1;
  const act = ACTION[cmd.action] ?? { label: cmd.action };
  return h('div', { class: 'command-box', role: 'status', 'aria-live': 'polite' }, [
    h('div', { class: 'command-title' }, [
      h('strong', { text: act.label }),
      h('span', { class: failed ? '' : 'muted', text: COMMAND_STATUS[cmd.status] ?? cmd.status }),
    ]),
    h('div', { class: 'steps' }, order.map((s, i) => h('span', {
      class: 'step', text: labels[i], dataset: { done: String(i <= idx), error: String(failed && i === idx + 1) },
    }))),
    failed || cmd.error ? h('p', { class: 'caption', text: COMMAND_ERROR[cmd.error] ?? 'O comando não foi concluído.' }) : null,
  ]);
}

export function emptyState({ iconName = 'i-info', title, text, action }) {
  return h('div', { class: 'empty' }, [icon(iconName), h('h3', { text: title }), h('p', { text }), action ?? null]);
}

export function errorState(text, onRetry) {
  return h('div', { class: 'empty', role: 'alert' }, [
    icon('i-alert'), h('h3', { text: 'Não foi possível carregar' }), h('p', { text }),
    onRetry ? button('Tentar de novo', { onClick: onRetry }) : null,
  ]);
}

export const skeleton = (cls) => h('div', { class: `skeleton ${cls}`, 'aria-hidden': 'true' });

/* ---------- Diálogo / folha inferior ---------- */

export function openSheet(render) {
  const dlg = $('sheet');
  const body = $('sheet-body');
  body.replaceChildren();
  return new Promise((resolve) => {
    const close = (value) => {
      dlg.close();
      resolve(value);
    };
    body.append(...[].concat(render(close)));
    dlg.onclose = () => resolve(undefined);
    dlg.oncancel = () => resolve(undefined);
    dlg.onclick = (e) => {
      if (e.target === dlg) close(undefined);
    };
    dlg.showModal();
    body.querySelector('[autofocus], input, select, .btn-primary, .btn')?.focus();
  });
}

// Confirmação explícita. Em ações destrutivas o botão principal é vermelho e o padrão (Esc) é cancelar.
export function confirmDialog({ title, text, confirmLabel = 'Confirmar', destructive = false, extra = null }) {
  return openSheet((close) => [
    h('h2', { id: 'sheet-title', text: title }),
    h('p', { class: 'muted', text }),
    extra,
    h('div', { class: 'sheet-actions' }, [
      button('Cancelar', { variant: 'btn-ghost', onClick: () => close(false) }),
      button(confirmLabel, { variant: destructive ? 'btn-danger-solid' : 'btn-primary', onClick: () => close(true) }),
    ]),
  ]);
}

export function toast(text, tone = 'info', ms = 4500) {
  const name = tone === 'danger' ? 'i-alert' : tone === 'success' ? 'i-check' : 'i-info';
  const box = $('toasts');
  // Sem repetir o mesmo aviso e no máximo 2 na tela (não cobrem o conteúdo).
  if ([...box.children].some((n) => n.textContent === text)) return;
  const node = h('div', { class: 'toast', dataset: { tone }, role: tone === 'danger' ? 'alert' : 'status' }, [icon(name), h('span', { text })]);
  box.append(node);
  while (box.children.length > 2) box.firstChild.remove();
  setTimeout(() => node.remove(), ms);
}

export function field({ id, label, type = 'text', value = '', hint, autocomplete, inputmode, placeholder, required = false }) {
  const input = h('input', {
    id, name: id, type, class: 'input', value, autocomplete, inputmode, placeholder, required,
    'aria-describedby': `${id}-err${hint ? ` ${id}-hint` : ''}`,
  });
  return h('div', { class: 'field' }, [
    h('label', { for: id, text: label }),
    input,
    hint ? h('p', { class: 'field-hint', id: `${id}-hint`, text: hint }) : null,
    h('p', { class: 'field-error', id: `${id}-err` }),
  ]);
}

export function showFieldError(id, message) {
  const input = $(id);
  const err = $(`${id}-err`);
  if (input) input.setAttribute('aria-invalid', message ? 'true' : 'false');
  if (err) err.textContent = message ?? '';
}

export { formatId };
