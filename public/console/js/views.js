// Telas do painel. Cada tela monta a parte fixa uma vez e registra `onChange` para atualizar só
// as partes que mudam em tempo real (sem perder o que a pessoa está digitando).

import { checkPassword } from '/shared/password-policy.js';
import { ACTION_INFO, normalizeBroadcast, normalizeMac } from '/shared/power.js';
import { api, newKey } from './api.js';
import {
  ACTION, API_ERROR, COMMAND_ERROR, dateTime, day, eventText, formatId, greeting, relative, time,
} from './format.js';
import {
  $, button, commandProgress, confirmDialog, deviceHeader, emptyState, errorState, field, h, icon, metrics,
  openSheet, setBusy, showFieldError, skeleton, statusBadge, toast,
} from './ui.js';

const apiMessage = (err) => API_ERROR[err?.code] ?? 'Não foi possível concluir. Tente de novo.';

/* ================= Comandos ================= */

const DEVICE_ACTIONS = ['shutdown', 'restart', 'sleep', 'lock'];

function availability(ctx, device, action) {
  if (!ctx.store.connected) return { ok: false, hint: 'Sem conexão' };
  if (action === 'wake') {
    if (device.agentConnected) return { ok: false, hint: 'Já está ligado' };
    if (!device.network.wolEnabled || !device.network.macAddress) return { ok: false, hint: 'Configure o Wake-on-LAN' };
    return { ok: true };
  }
  if (!device.agentConnected) return { ok: false, hint: 'Offline' };
  if (!device.capabilities.power?.includes(action)) return { ok: false, hint: 'Libere no PC' };
  return { ok: true };
}

export async function runCommand(ctx, device, action) {
  const info = ACTION[action];
  let reason = '';
  if (ACTION_INFO[action]?.destructive) {
    const reasonField = action === 'restart' ? field({ id: 'cmd-reason', label: 'Motivo (opcional, fica no histórico)', placeholder: 'Ex.: atualização instalada' }) : null;
    const texts = {
      shutdown: `${device.name} vai mostrar um aviso e desligar em instantes. Quem estiver usando pode perder trabalho não salvo. Uma sessão remota em andamento será encerrada.`,
      restart: `${device.name} vai mostrar um aviso e reiniciar. A conexão com ele cai e o painel acompanha a volta.`,
      sleep: `${device.name} vai suspender. Para acordar à distância, o Wake-on-LAN precisa estar configurado e funcionando.`,
    };
    const ok = await confirmDialog({
      title: `${info.label} ${device.name}?`, text: texts[action], confirmLabel: info.label, destructive: action !== 'sleep', extra: reasonField,
    });
    if (!ok) return;
    reason = reasonField ? reasonField.querySelector('input').value.trim() : '';
  }
  try {
    const { command } = await api.command(device.id, { action, idempotencyKey: newKey(), confirm: true, reason });
    ctx.store.trackCommand(command);
    if (command.status === 'rejected') toast(COMMAND_ERROR[command.error] ?? 'Comando recusado.', 'danger', 7000);
  } catch (err) {
    toast(apiMessage(err), 'danger');
  }
}

function actionGrid(ctx, device, { compact = false } = {}) {
  const list = device.agentConnected || device.state === 'restarting'
    ? DEVICE_ACTIONS
    : ['wake'];
  const shuttingDown = ['shutting_down', 'restarting'].includes(device.state) && device.capabilities.power?.includes('cancel_shutdown');
  const actions = shuttingDown && device.agentConnected ? ['cancel_shutdown', ...list.filter((a) => a !== 'shutdown' && a !== 'restart')] : list;
  const grid = h('div', { class: 'actions', role: 'group', 'aria-label': 'Ações rápidas' });
  for (const action of actions) {
    const info = ACTION[action];
    const avail = availability(ctx, device, action);
    const btn = h('button', {
      type: 'button', class: 'action', disabled: !avail.ok, dataset: { tone: info.tone ?? '', action },
      'aria-label': avail.ok ? info.label : `${info.label} (${avail.hint})`,
    }, [icon(info.icon), h('span', { text: info.label }), !avail.ok && !compact ? h('span', { class: 'action-hint', text: avail.hint }) : null]);
    btn.addEventListener('click', async () => {
      btn.setAttribute('aria-busy', 'true');
      await runCommand(ctx, device, action);
      btn.removeAttribute('aria-busy');
    });
    grid.append(btn);
  }
  if (device.agentConnected) {
    grid.append(h('a', { class: 'action', href: '#/remoto' }, [icon('i-remote'), h('span', { text: 'Acessar' })]));
  }
  return grid;
}

function deviceCard(ctx, device, { primary = false } = {}) {
  const card = h('article', { class: 'card', 'aria-label': device.name });
  const head = h('a', { class: 'card-link', href: `#/dispositivo/${device.id}`, 'aria-label': `Abrir ${device.name}` }, deviceHeader(device, { link: true }));
  card.append(head);
  if (primary) card.append(metrics(device));
  card.append(actionGrid(ctx, device, { compact: !primary }));
  const cmd = ctx.store.lastCommand(device.id);
  if (cmd && Date.now() - cmd.createdAt < 15 * 60_000) card.append(commandProgress(cmd));
  return card;
}

/* ================= Início ================= */

export function home(ctx) {
  const { user } = ctx.store;
  const initial = (user.name || user.email).trim().charAt(0).toUpperCase();
  const root = h('section', { class: 'screen', 'aria-labelledby': 'home-title' }, [
    h('header', { class: 'home-head' }, [
      h('span', { class: 'avatar', 'aria-hidden': 'true', text: initial }),
      h('div', { class: 'greeting' }, [h('p', { text: greeting() }), h('h1', { id: 'home-title', text: user.name.split(' ')[0] })]),
      h('a', { class: 'icon-btn', href: '#/historico', 'aria-label': 'Histórico e notificações', title: 'Histórico' }, [icon('i-history'), h('span', { class: 'dot', id: 'unread-dot', hidden: !ctx.store.unread })]),
      h('a', { class: 'icon-btn', href: '#/perfil', 'aria-label': 'Configurações', title: 'Configurações' }, icon('i-settings')),
    ]),
  ]);
  const stats = h('div', { class: 'stats', 'aria-label': 'Resumo' });
  const main = h('div', { class: 'section' });
  const others = h('div', { class: 'section' });
  root.append(stats, main, others);

  function render() {
    const devices = ctx.store.deviceList();
    if (!ctx.store.loaded) {
      stats.replaceChildren(...[1, 2, 3, 4].map(() => skeleton('skeleton-stat')));
      main.replaceChildren(skeleton('skeleton-card'));
      return;
    }
    const count = (s) => devices.filter((d) => d.state === s).length;
    const stat = (label, value, iconName) => h('div', { class: 'stat' }, [
      h('div', { class: 'stat-value', text: String(value) }), h('div', { class: 'stat-label' }, [icon(iconName, 'icon icon-sm'), label]),
    ]);
    stats.replaceChildren(
      stat('Computadores', devices.length, 'i-monitor'),
      stat('Online', count('online'), 'i-check'),
      stat('Offline', count('offline') + count('unknown'), 'i-offline'),
      stat('Suspensos', count('sleeping'), 'i-moon'),
    );
    if (!devices.length) {
      main.replaceChildren(emptyState({
        iconName: 'i-monitor', title: 'Nenhum computador ainda',
        text: 'Vincule seu primeiro computador para ver o estado dele e controlá-lo daqui.',
        action: button('Adicionar computador', { variant: 'btn-primary', iconName: 'i-plus', onClick: () => pairSheet(ctx) }),
      }));
      others.replaceChildren();
      return;
    }
    // Principal: o primeiro online; senão, o visto mais recentemente.
    const primary = [...devices].sort((a, b) => Number(b.agentConnected) - Number(a.agentConnected) || (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0))[0];
    main.replaceChildren(h('div', { class: 'section-head' }, [h('h2', { text: 'Computador principal' })]), deviceCard(ctx, primary, { primary: true }));
    const rest = devices.filter((d) => d.id !== primary.id);
    others.replaceChildren(...(rest.length ? [
      h('div', { class: 'section-head' }, [h('h2', { text: 'Outros computadores' }), h('a', { href: '#/dispositivos', class: 'caption', text: 'Ver todos' })]),
      ...rest.map((d) => deviceCard(ctx, d)),
    ] : []));
  }
  ctx.onChange(render);
  render();
  return root;
}

/* ================= Dispositivos ================= */

export function devices(ctx) {
  const list = h('div');
  const root = h('section', { class: 'screen', 'aria-labelledby': 'dev-title' }, [
    h('header', { class: 'page-head' }, [
      h('h1', { id: 'dev-title', text: 'Dispositivos' }),
      button('Adicionar', { variant: 'btn-primary btn-sm', iconName: 'i-plus', onClick: () => pairSheet(ctx) }),
    ]),
    list,
  ]);
  function render() {
    const all = ctx.store.deviceList();
    if (!ctx.store.loaded) return list.replaceChildren(skeleton('skeleton-card'));
    if (!all.length) {
      return list.replaceChildren(emptyState({
        iconName: 'i-link', title: 'Vincule um computador',
        text: 'Gere um código aqui e digite no app Ponte do computador. O código vale 10 minutos e só uma vez.',
        action: button('Adicionar computador', { variant: 'btn-primary', iconName: 'i-plus', onClick: () => pairSheet(ctx) }),
      }));
    }
    list.replaceChildren(...all.map((d) => deviceCard(ctx, d)));
  }
  ctx.onChange(render);
  render();
  return root;
}

export async function pairSheet(ctx) {
  let code;
  try {
    code = await api.pairingCode();
  } catch (err) {
    return toast(apiMessage(err), 'danger');
  }
  const formatted = `${code.code.slice(0, 4)}-${code.code.slice(4)}`;
  const known = new Set(ctx.store.deviceList().map((d) => d.id));
  const remaining = h('p', { class: 'caption', role: 'timer' });
  let timer;
  const result = openSheet((close) => {
    const tick = () => {
      const left = Math.max(0, code.expiresAt - Date.now());
      remaining.textContent = left ? `Vale por mais ${Math.ceil(left / 60_000)} min, uma única vez.` : 'Código expirado. Gere outro.';
      if (!left) clearInterval(timer);
    };
    tick();
    timer = setInterval(tick, 5000);
    // Fecha sozinho quando o computador novo aparece (evento em tempo real).
    const off = ctx.onChange(() => {
      const fresh = ctx.store.deviceList().find((d) => !known.has(d.id));
      if (fresh) {
        off();
        close(fresh);
      }
    }, { persistent: true });
    return [
      h('h2', { id: 'sheet-title', text: 'Adicionar computador' }),
      h('p', { class: 'muted', text: 'Digite este código no app Ponte do computador:' }),
      h('div', { class: 'pair-code', text: formatted, 'aria-label': `Código ${code.code.split('').join(' ')}` }),
      remaining,
      h('ol', { class: 'steps-list' }, [
        h('li', { text: 'Instale e abra o Ponte no computador (Windows, macOS ou Linux).' }),
        h('li', {}, ['Em ', h('strong', { text: 'Ajustes › Servidor da organização' }), ', use ', h('span', { class: 'mono', text: location.origin }), ' e salve.']),
        h('li', {}, ['Em ', h('strong', { text: 'Ajustes › Painel Ponte' }), ', digite o código e toque em Vincular.']),
      ]),
      h('div', { class: 'sheet-actions' }, [button('Fechar', { onClick: () => close(undefined) })]),
    ];
  });
  const device = await result;
  clearInterval(timer);
  if (device) {
    toast(`${device.name} foi vinculado.`, 'success');
    location.hash = `#/dispositivo/${device.id}`;
  }
}

/* ================= Detalhe do dispositivo ================= */

export function device(ctx, id) {
  const top = h('div');
  const info = h('div');
  const history = h('ul', { class: 'list', 'aria-label': 'Histórico deste computador' });
  const title = h('h1', { id: 'device-title', text: 'Computador' });
  const root = h('section', { class: 'screen', 'aria-labelledby': 'device-title' }, [
    h('header', { class: 'page-head' }, [
      h('a', { class: 'icon-btn', href: '#/dispositivos', 'aria-label': 'Voltar para Dispositivos' }, icon('i-back')),
      title,
    ]),
    top,
  ]);
  let built = false;

  function render() {
    const d = ctx.store.devices.get(id);
    if (!ctx.store.loaded) return top.replaceChildren(skeleton('skeleton-card'));
    if (!d) {
      return top.replaceChildren(emptyState({ iconName: 'i-monitor', title: 'Computador não encontrado', text: 'Ele pode ter sido removido da sua conta.' }));
    }
    title.textContent = d.name;
    document.title = `${d.name} · Ponte`;
    const card = h('div', { class: 'card' }, [deviceHeader(d), metrics(d), actionGrid(ctx, d)]);
    const cmd = ctx.store.lastCommand(d.id);
    if (cmd) card.append(commandProgress(cmd));
    top.firstChild ? top.firstChild.replaceWith(card) : top.append(card);
    info.replaceChildren(infoList(d));
    if (!built) {
      built = true;
      top.append(
        h('div', { class: 'section grid-2' }, [
          h('div', {}, [h('div', { class: 'section-head' }, [h('h2', { text: 'Informações' })]), info]),
          h('div', {}, [h('div', { class: 'section-head' }, [h('h2', { text: 'Ligar à distância (Wake-on-LAN)' })]), wolForm(ctx, d)]),
        ]),
        h('div', { class: 'section' }, [h('div', { class: 'section-head' }, [h('h2', { text: 'Nome' })]), renameForm(ctx, d)]),
        h('div', { class: 'section' }, [h('div', { class: 'section-head' }, [h('h2', { text: 'Atividade recente' }), h('a', { href: '#/historico', class: 'caption', text: 'Ver tudo' })]), history]),
        h('div', { class: 'section' }, [button('Remover do painel', { variant: 'btn-danger btn-block', iconName: 'i-trash', onClick: () => removeDevice(ctx, d) })]),
      );
      loadHistory();
    }
  }

  async function loadHistory() {
    try {
      const { events } = await api.events({ deviceId: id, limit: 8 });
      history.replaceChildren(...(events.length ? events.map((e) => eventRow(ctx, e)) : [h('li', { class: 'row muted', text: 'Nada registrado ainda.' })]));
    } catch {
      history.replaceChildren(h('li', { class: 'row muted', text: 'Histórico indisponível agora.' }));
    }
  }

  ctx.onChange(render);
  ctx.onEvent((e) => {
    if (e.deviceId === id) history.prepend(eventRow(ctx, e));
  });
  render();
  return root;
}

function infoList(d) {
  const power = d.capabilities.power ?? [];
  const row = (label, value) => h('li', { class: 'row' }, [h('span', { class: 'row-text' }, [h('span', { class: 'row-sub', text: label }), h('span', { class: 'row-title', text: value })])]);
  return h('ul', { class: 'list' }, [
    row('ID no painel', formatId(d.id)),
    row('Sistema', [d.os, d.telemetry?.osVersion].filter(Boolean).join(' · ') || 'Desconhecido'),
    row('Versão do agente', d.agentVersion || '—'),
    row('Vinculado em', dateTime(d.pairedAt)),
    row('Última conexão', d.agentConnected ? 'Conectado agora' : (d.lastSeenAt ? dateTime(d.lastSeenAt) : 'Nunca')),
    row('Comandos liberados no PC', power.length ? power.filter((a) => a !== 'cancel_shutdown').map((a) => ACTION[a].label).join(', ') : 'Nenhum (libere em Ponte › Ajustes › Painel Ponte)'),
    row('Pode ligar outros PCs da rede', d.capabilities.wakeRelay ? 'Sim' : 'Não'),
  ]);
}

function wolForm(ctx, d) {
  const form = h('form', { class: 'card', novalidate: true });
  const enabled = h('input', { type: 'checkbox', role: 'switch', class: 'switch', id: 'wol-enabled', checked: d.network.wolEnabled });
  form.append(
    h('label', { class: 'switch-row', for: 'wol-enabled' }, [h('span', { class: 'row-text' }, [h('span', { class: 'row-title', text: 'Permitir ligar este computador' }), h('span', { class: 'row-sub', text: 'Outro PC seu, ligado e na mesma rede, envia o sinal.' })]), enabled]),
    field({ id: 'wol-mac', label: 'Endereço MAC da placa de rede (cabo)', value: d.network.macAddress ?? '', placeholder: '3C-52-82-1A-2B-3C', autocomplete: 'off', hint: 'No Windows: Prompt de Comando › getmac /v. Use o da placa com cabo (Ethernet).' }),
    field({ id: 'wol-broadcast', label: 'Endereço de broadcast', value: d.network.broadcastAddress ?? '', placeholder: '255.255.255.255', inputmode: 'decimal', autocomplete: 'off', hint: 'Deixe vazio para 255.255.255.255. Só redes privadas são aceitas.' }),
    h('details', { class: 'caption' }, [
      h('summary', { text: 'Como preparar o computador (necessário)' }),
      h('ol', { class: 'steps-list' }, [
        h('li', { text: 'BIOS/UEFI: ative "Wake on LAN" / "Power On by PCI-E" e desative "ErP Ready" ou "Deep Sleep" (eles cortam a energia da placa de rede).' }),
        h('li', { text: 'Windows › Gerenciador de Dispositivos › placa de rede › Gerenciamento de Energia: marque "Permitir que este dispositivo ative o computador" e "Somente pacote mágico". Em Avançado, ative "Wake on Magic Packet".' }),
        h('li', { text: 'Painel de Controle › Opções de Energia › "Escolher a função dos botões": desative a Inicialização Rápida (Fast Startup), que costuma impedir o Wake-on-LAN após desligar.' }),
        h('li', { text: 'Use cabo de rede: por Wi-Fi o Wake-on-LAN raramente funciona com o PC desligado.' }),
        h('li', { text: 'Fora de casa, o sinal é enviado por outro computador seu que esteja ligado na mesma rede (com "Ligar outros computadores desta rede" ativo no Ponte dele). Não abrimos portas do roteador para a internet.' }),
      ]),
      h('p', { text: 'Depende da placa-mãe, da placa de rede e do roteador: alguns computadores não suportam.' }),
    ]),
  );
  const save = button('Salvar', { variant: 'btn-primary', type: 'submit' });
  form.append(h('div', { class: 'sheet-actions' }, [save]));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    // Mesmas regras do servidor (shared/power.js): erro na hora, junto ao campo.
    const mac = $('wol-mac').value.trim();
    const broadcast = $('wol-broadcast').value.trim();
    const macError = mac && !normalizeMac(mac) ? API_ERROR.invalid_mac : (enabled.checked && !mac ? 'Informe o endereço MAC para ligar à distância.' : '');
    const broadcastError = normalizeBroadcast(broadcast) ? '' : API_ERROR.invalid_broadcast;
    showFieldError('wol-mac', macError);
    showFieldError('wol-broadcast', broadcastError);
    if (macError || broadcastError) return $(macError ? 'wol-mac' : 'wol-broadcast').focus();
    setBusy(save, true, 'Salvando…');
    try {
      await api.updateDevice(d.id, { wolEnabled: enabled.checked, macAddress: mac, broadcastAddress: broadcast });
      toast('Wake-on-LAN salvo.', 'success');
    } catch (err) {
      if (err.code === 'invalid_mac') showFieldError('wol-mac', apiMessage(err));
      else if (err.code === 'invalid_broadcast') showFieldError('wol-broadcast', apiMessage(err));
      else toast(apiMessage(err), 'danger');
    } finally {
      setBusy(save, false);
    }
  });
  return form;
}

function renameForm(ctx, d) {
  const form = h('form', { class: 'card', novalidate: true }, [field({ id: 'dev-name', label: 'Nome exibido no painel', value: d.name, autocomplete: 'off' })]);
  const save = button('Renomear', { type: 'submit' });
  form.append(h('div', { class: 'sheet-actions' }, [save]));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    setBusy(save, true);
    try {
      await api.updateDevice(d.id, { name: $('dev-name').value });
      showFieldError('dev-name', '');
      toast('Nome alterado.', 'success');
    } catch (err) {
      showFieldError('dev-name', apiMessage(err));
    } finally {
      setBusy(save, false);
    }
  });
  return form;
}

async function removeDevice(ctx, d) {
  const ok = await confirmDialog({
    title: `Remover ${d.name}?`,
    text: 'O computador sai da sua conta na hora e não aceita mais comandos do painel. Para voltar, será preciso vincular de novo com um código.',
    confirmLabel: 'Remover', destructive: true,
  });
  if (!ok) return;
  try {
    await api.removeDevice(d.id);
    toast('Computador removido.', 'success');
    location.hash = '#/dispositivos';
  } catch (err) {
    toast(apiMessage(err), 'danger');
  }
}

/* ================= Acesso remoto ================= */

export function remote(ctx) {
  const list = h('div');
  const root = h('section', { class: 'screen', 'aria-labelledby': 'remote-title' }, [
    h('header', { class: 'page-head' }, [h('div', {}, [h('h1', { id: 'remote-title', text: 'Acesso remoto' }), h('p', { class: 'page-sub', text: 'Tela, teclado e mouse, cifrados de ponta a ponta.' })])]),
    h('div', { class: 'card' }, [
      h('div', { class: 'device-head' }, [h('span', { class: 'device-icon', dataset: { state: 'online' } }, icon('i-remote')), h('span', { class: 'device-title' }, [h('strong', { text: 'Sessão com convite' }), h('span', { class: 'device-meta', text: 'Alguém no computador gera um convite e aprova o acesso. Funciona pelo navegador, inclusive no celular.' })])]),
      h('div', { class: 'actions' }, [h('a', { class: 'action', href: '/#prestar' }, [icon('i-remote'), h('span', { text: 'Conectar com convite' })])]),
    ]),
    h('div', { class: 'section' }, [h('div', { class: 'section-head' }, [h('h2', { text: 'Seus computadores' })]), list]),
    h('div', { class: 'banner section' }, [icon('i-info'), h('span', { text: 'Entrar sem alguém aprovar (acesso sem supervisão) hoje funciona a partir do app Ponte no computador (Prestar suporte › Sem supervisão), com a senha definida no PC de destino. O acesso sem supervisão pelo celular está em desenvolvimento: ele exigirá autorizar este navegador no próprio computador, para o servidor nunca conseguir entrar sozinho.' })]),
  ]);
  function render() {
    const all = ctx.store.deviceList();
    list.replaceChildren(...(all.length ? [h('ul', { class: 'list' }, all.map((d) => h('li', {}, h('a', { class: 'row', href: `#/dispositivo/${d.id}` }, [
      h('span', { class: 'row-text' }, [h('span', { class: 'row-title', text: d.name }), h('span', { class: 'row-sub', text: d.agentConnected ? 'Online — pronto para receber convite' : 'Offline' })]),
      statusBadge(d.state), icon('i-chevron', 'icon chev'),
    ]))))] : [h('p', { class: 'muted', text: 'Nenhum computador vinculado.' })]));
  }
  ctx.onChange(render);
  render();
  return root;
}

/* ================= Automações ================= */

export function automations() {
  return h('section', { class: 'screen', 'aria-labelledby': 'auto-title' }, [
    h('header', { class: 'page-head' }, [h('h1', { id: 'auto-title', text: 'Automações' })]),
    emptyState({
      iconName: 'i-zap', title: 'Em desenvolvimento',
      text: 'Agendar desligamento, ligar em horário programado e avisos de computador offline chegam na próxima etapa. Nada aqui executa ações ainda.',
    }),
  ]);
}

/* ================= Histórico ================= */

function eventRow(ctx, e) {
  const t = eventText(e, (id) => ctx.store.devices.get(id)?.name);
  return h('li', { class: 'row' }, [
    h('span', { class: 'event-icon', dataset: { tone: t.tone ?? '' } }, icon(t.icon, 'icon icon-sm')),
    h('span', { class: 'row-text' }, [h('span', { class: 'row-title', text: t.label }), t.sub ? h('span', { class: 'row-sub', text: t.sub }) : null]),
    h('time', { class: 'caption', datetime: new Date(e.createdAt).toISOString(), title: dateTime(e.createdAt), text: time(e.createdAt) }),
  ]);
}

export function historyView(ctx) {
  ctx.store.markRead();
  const body = h('div', {}, skeleton('skeleton-card'));
  const more = button('Carregar mais', { variant: 'btn-block', hidden: true });
  const root = h('section', { class: 'screen', 'aria-labelledby': 'hist-title' }, [
    h('header', { class: 'page-head' }, [h('div', {}, [h('h1', { id: 'hist-title', text: 'Histórico' }), h('p', { class: 'page-sub', text: 'Guardado por 90 dias. Sem conteúdo de tela, arquivos ou senhas.' })])]),
    body, h('div', { class: 'section' }, more),
  ]);
  let oldest = null;
  let lastDay = '';
  let currentList = null;
  const append = (events) => {
    for (const e of events) {
      const d = day(e.createdAt);
      if (d !== lastDay) {
        lastDay = d;
        currentList = h('ul', { class: 'list' });
        body.append(h('h2', { class: 'event-day', text: d }), currentList);
      }
      currentList.append(eventRow(ctx, e));
      oldest = e.id;
    }
  };
  async function load() {
    setBusy(more, true);
    try {
      const { events } = await api.events({ before: oldest, limit: 40 });
      if (oldest === null) body.replaceChildren();
      if (oldest === null && !events.length) body.append(emptyState({ iconName: 'i-history', title: 'Nada por aqui ainda', text: 'Vínculos, comandos e mudanças de estado aparecem aqui.' }));
      append(events);
      more.hidden = events.length < 40;
    } catch (err) {
      if (oldest === null) body.replaceChildren(errorState(apiMessage(err), load));
      else toast(apiMessage(err), 'danger');
    } finally {
      setBusy(more, false);
    }
  }
  more.addEventListener('click', load);
  ctx.onEvent(() => ctx.store.markRead());
  load();
  return root;
}

/* ================= Perfil e configurações ================= */

export function profile(ctx) {
  const { user } = ctx.store;
  const sessions = h('ul', { class: 'list', 'aria-label': 'Navegadores conectados' }, h('li', { class: 'row muted', text: 'Carregando…' }));
  const root = h('section', { class: 'screen', 'aria-labelledby': 'profile-title' }, [
    h('header', { class: 'page-head' }, [h('h1', { id: 'profile-title', text: 'Perfil e configurações' })]),
    h('div', { class: 'card' }, [h('div', { class: 'device-head' }, [
      h('span', { class: 'avatar', 'aria-hidden': 'true', text: (user.name || '?').charAt(0).toUpperCase() }),
      h('span', { class: 'device-title' }, [h('strong', { text: user.name }), h('span', { class: 'device-meta', text: user.email })]),
    ])]),
    h('div', { class: 'section' }, [
      h('div', { class: 'section-head' }, [h('h2', { text: 'Navegadores conectados' })]),
      sessions,
      h('p', { class: 'caption', text: 'Desconectar um navegador encerra a sessão dele na hora.' }),
    ]),
    h('div', { class: 'section' }, [h('div', { class: 'section-head' }, [h('h2', { text: 'Segurança' })]), passwordForm()]),
    h('div', { class: 'section' }, [
      h('div', { class: 'section-head' }, [h('h2', { text: 'Sobre' })]),
      h('ul', { class: 'list' }, [
        h('li', { class: 'row' }, [h('span', { class: 'row-text' }, [h('span', { class: 'row-title', text: 'Aparência' }), h('span', { class: 'row-sub', text: 'Tema escuro' })])]),
        h('li', { class: 'row' }, [h('span', { class: 'row-text' }, [h('span', { class: 'row-title', text: 'Notificações' }), h('span', { class: 'row-sub', text: 'Avisos dentro do painel enquanto ele está aberto. Notificações push estão em desenvolvimento.' })])]),
        h('li', { class: 'row' }, [h('span', { class: 'row-text' }, [h('span', { class: 'row-title', text: 'Alexa' }), h('span', { class: 'row-sub', text: 'Planejado. Ainda não disponível.' })])]),
        h('li', { class: 'row' }, [h('span', { class: 'row-text' }, [h('span', { class: 'row-title', text: 'Versão' }), h('span', { class: 'row-sub', text: ctx.store.version || '—' })])]),
        h('li', {}, h('a', { class: 'row', href: '#/historico' }, [h('span', { class: 'row-text' }, h('span', { class: 'row-title', text: 'Histórico de atividades' })), icon('i-chevron', 'icon chev')])),
        h('li', {}, h('a', { class: 'row', href: '/' }, [h('span', { class: 'row-text' }, [h('span', { class: 'row-title', text: 'Suporte remoto com convite' }), h('span', { class: 'row-sub', text: 'Abre a ferramenta de suporte' })]), icon('i-chevron', 'icon chev')])),
      ]),
    ]),
    h('div', { class: 'section' }, [button('Sair da conta', { variant: 'btn-danger btn-block', iconName: 'i-logout', onClick: () => ctx.logout() })]),
  ]);

  async function loadSessions() {
    try {
      const { sessions: list } = await api.sessions();
      sessions.replaceChildren(...list.map((s) => h('li', { class: 'row' }, [
        h('span', { class: 'row-text' }, [
          h('span', { class: 'row-title', text: `${s.label || 'Navegador'}${s.current ? ' (este)' : ''}` }),
          h('span', { class: 'row-sub', text: `Entrou ${relative(s.createdAt)} · ativo ${relative(s.lastSeenAt)}` }),
        ]),
        s.current ? null : button('Desconectar', {
          variant: 'btn-ghost btn-sm', 'aria-label': `Desconectar ${s.label || 'navegador'}`,
          onClick: async () => {
            try {
              await api.revokeSession(s.id);
              toast('Navegador desconectado.', 'success');
              loadSessions();
            } catch (err) {
              toast(apiMessage(err), 'danger');
            }
          },
        }),
      ])));
    } catch (err) {
      sessions.replaceChildren(h('li', { class: 'row muted', text: apiMessage(err) }));
    }
  }
  loadSessions();
  return root;
}

function passwordForm() {
  const form = h('form', { class: 'card', novalidate: true }, [
    field({ id: 'pw-current', label: 'Senha atual', type: 'password', autocomplete: 'current-password' }),
    field({ id: 'pw-next', label: 'Nova senha', type: 'password', autocomplete: 'new-password', hint: 'Mínimo de 12 caracteres. Não reutilize senhas de outros serviços.' }),
  ]);
  const save = button('Trocar senha', { type: 'submit' });
  form.append(h('div', { class: 'sheet-actions' }, [save]));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const next = $('pw-next').value;
    const policy = checkPassword(next, { context: 'account' });
    showFieldError('pw-current', '');
    showFieldError('pw-next', policy.ok ? '' : policy.problems.join(' '));
    if (!policy.ok) return $('pw-next').focus();
    setBusy(save, true, 'Trocando…');
    try {
      await api.changePassword({ current: $('pw-current').value, next });
      form.reset();
      toast('Senha alterada.', 'success');
    } catch (err) {
      if (err.code === 'invalid_login') showFieldError('pw-current', 'Senha atual incorreta.');
      else showFieldError('pw-next', err.problems?.join(' ') ?? apiMessage(err));
    } finally {
      setBusy(save, false);
    }
  });
  return form;
}

/* ================= Entrar / criar conta ================= */

export function authView({ registrationOpen, setupRequired, onDone }) {
  let mode = setupRequired ? 'register' : 'login';
  const wrap = h('div', { class: 'auth-card' });
  function render() {
    const register = mode === 'register';
    const form = h('form', { novalidate: true }, [
      register ? field({ id: 'auth-name', label: 'Seu nome', autocomplete: 'name' }) : null,
      field({ id: 'auth-email', label: 'E-mail', type: 'email', autocomplete: 'email', inputmode: 'email' }),
      field({ id: 'auth-password', label: 'Senha', type: 'password', autocomplete: register ? 'new-password' : 'current-password', hint: register ? 'Mínimo de 12 caracteres, só para esta conta.' : undefined }),
      h('p', { class: 'field-error', id: 'auth-error', role: 'alert' }),
    ]);
    const submit = button(register ? 'Criar conta' : 'Entrar', { variant: 'btn-primary btn-block', type: 'submit' });
    form.append(submit);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      $('auth-error').textContent = '';
      const email = $('auth-email').value.trim();
      const password = $('auth-password').value;
      if (register) {
        const policy = checkPassword(password, { context: 'account' });
        if (!$('auth-name').value.trim()) return showFieldError('auth-name', 'Informe seu nome.');
        showFieldError('auth-name', '');
        if (!policy.ok) return showFieldError('auth-password', policy.problems.join(' '));
      }
      showFieldError('auth-password', '');
      setBusy(submit, true, register ? 'Criando…' : 'Entrando…');
      try {
        if (register) await api.register({ email, password, name: $('auth-name').value });
        const { user } = await api.login({ email, password });
        onDone(user);
      } catch (err) {
        $('auth-error').textContent = err.problems?.join(' ') ?? apiMessage(err);
      } finally {
        setBusy(submit, false);
      }
    });
    wrap.replaceChildren(...[
      h('div', { class: 'brand' }, [h('span', { class: 'brand-mark' }, icon('i-logo')), h('span', { class: 'brand-name', text: 'Ponte' })]),
      h('h1', { text: register ? 'Crie sua conta' : 'Seus computadores, na palma da mão.' }),
      h('p', { class: 'muted', text: register ? (setupRequired ? 'Primeiro acesso a este servidor: a conta criada agora será a dona dele.' : 'Uma conta para ver e controlar os seus computadores.') : 'Entre para ver, ligar e controlar seus computadores.' }),
      h('div', { class: 'section' }, form),
      registrationOpen ? h('p', { class: 'auth-switch' }, [
        register ? 'Já tem conta? ' : 'Primeira vez aqui? ',
        h('button', { type: 'button', class: 'link-btn', text: register ? 'Entrar' : 'Criar conta', onClick: () => { mode = register ? 'login' : 'register'; render(); } }),
      ]) : null,
    ].filter(Boolean));
    wrap.querySelector('input')?.focus();
  }
  render();
  return wrap;
}
