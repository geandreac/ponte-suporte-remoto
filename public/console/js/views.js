// Telas do painel. Cada tela monta a parte fixa uma vez e registra `onChange` para atualizar só
// as partes que mudam em tempo real (sem perder o que a pessoa está digitando).

import { checkPassword } from '/shared/password-policy.js';
import { AUTOMATION_ACTIONS, describeDays, WEEKDAYS } from '/shared/automation.js';
import { ACTION_INFO, normalizeBroadcast, normalizeMac } from '/shared/power.js';
import { AUTH_CODE_PATTERN, authMac, generateKeyPair, normalizeAuthCode } from '/shared/remote-key.js';
import { deleteRemoteKey, listRemoteKeys, remoteKeysSupported, saveRemoteKey } from '/js/remote-keys.js';
import { api, newKey } from './api.js';
import {
  ACTION, API_ERROR, automationResult, COMMAND_ERROR, dateTime, day, eventText, formatId, greeting, relative, REMOTE_AUTH, time,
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
  if (device.agentConnected && device.capabilities.remote) {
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
  const remoteBox = h('div', { class: 'card' });
  let keys = new Map();
  const renderRemote = () => {
    const d = ctx.store.devices.get(id);
    if (d) remoteBox.replaceChildren(remoteAccess(ctx, d, keys, renderRemote));
  };
  loadKeys().then((k) => {
    keys = k;
    renderRemote();
  });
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
    renderRemote();
    if (!built) {
      built = true;
      top.append(
        h('div', { class: 'section grid-2' }, [
          h('div', {}, [h('div', { class: 'section-head' }, [h('h2', { text: 'Informações' })]), info]),
          h('div', {}, [h('div', { class: 'section-head' }, [h('h2', { text: 'Ligar à distância (Wake-on-LAN)' })]), wolForm(ctx, d)]),
        ]),
        h('div', { class: 'section' }, [h('div', { class: 'section-head' }, [h('h2', { text: 'Acesso remoto por este aparelho' })]), remoteBox]),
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

async function loadKeys() {
  if (!remoteKeysSupported()) return new Map();
  return new Map((await listRemoteKeys()).map((k) => [k.remoteDeviceId, k]));
}

const accessUrl = (remoteDeviceId) => `/?acessar=${remoteDeviceId}#prestar`;

// Bloco de acesso remoto de um computador: o que dá para fazer a partir deste aparelho.
function remoteAccess(ctx, d, keys, refresh) {
  const remote = d.capabilities.remote;
  const key = remote ? keys.get(remote.deviceId) : null;
  const line = (text) => h('p', { class: 'muted', text });
  if (!remoteKeysSupported()) return line('Este navegador não guarda chaves com segurança (IndexedDB/WebCrypto indisponível). Use um navegador atualizado.');
  if (!remote) {
    return h('div', {}, [
      line(d.agentConnected
        ? 'Para acessar este computador daqui, ative "Acessar computador sem supervisão" nos Ajustes do Ponte nele.'
        : 'Computador offline. O acesso remoto depende do Ponte aberto nele, com "Acessar computador sem supervisão" ativado.'),
    ]);
  }
  if (key) {
    const forget = button('Remover deste aparelho', {
      variant: 'btn-ghost btn-sm',
      onClick: async () => {
        const ok = await confirmDialog({
          title: 'Remover a autorização deste aparelho?',
          text: `A chave guardada neste navegador para ${d.name} será apagada. Para revogar também no computador, use Ajustes › Acessar computador sem supervisão nele.`,
          confirmLabel: 'Remover', destructive: true,
        });
        if (!ok) return;
        await deleteRemoteKey(remote.deviceId);
        keys.delete(remote.deviceId);
        toast('Autorização removida deste aparelho.', 'success');
        refresh();
      },
    });
    return h('div', {}, [
      h('p', { class: 'muted', text: `Autorizado como "${key.name}" em ${dateTime(key.createdAt)}.` }),
      h('div', { class: 'sheet-actions' }, [
        forget,
        h('a', { class: 'btn btn-primary', href: accessUrl(remote.deviceId), 'data-remote-access': d.id }, [icon('i-remote'), h('span', { text: 'Acessar' })]),
      ]),
    ]);
  }
  return h('div', {}, [
    line('Autorize este aparelho uma vez, com você no computador: ele mostra um código que você digita aqui.'),
    h('div', { class: 'sheet-actions' }, [
      button('Autorizar este aparelho', {
        variant: 'btn-primary', iconName: 'i-shield',
        disabled: !d.agentConnected || !ctx.store.connected,
        onClick: async () => {
          const saved = await authorizeSheet(ctx, d);
          if (saved) {
            keys.set(saved.remoteDeviceId, saved);
            refresh();
          }
        },
      }),
    ]),
    d.agentConnected ? null : line('Computador offline agora.'),
  ]);
}

function defaultPhoneName(ctx) {
  const ua = navigator.userAgent;
  const kind = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : 'Navegador';
  const first = (ctx.store.user?.name ?? '').split(' ')[0];
  return first ? `${kind} de ${first}` : kind;
}

// Autorizar este aparelho: pede ao computador, espera o código aparecer na tela dele, gera a
// chave aqui (não exportável) e envia a chave pública com a prova feita com o código.
export async function authorizeSheet(ctx, d) {
  let request = null;
  let saved = null;
  let poll = null;
  let onStatus = () => {};
  const listener = (e) => {
    if (request && e.detail.id === request.id) onStatus(e.detail);
  };
  window.addEventListener('ponte:remote-auth', listener);

  const result = openSheet((close) => {
    const body = h('div');
    const statusLine = h('p', { class: 'muted', role: 'status', 'aria-live': 'polite' });
    const finalStates = new Set(['approved', 'wrong_code', 'cancelled', 'busy', 'unavailable', 'expired', 'failed']);
    let stage = 'intro';
    let pair = null; // chave gerada só quando o código é digitado

    const actions = (...btns) => h('div', { class: 'sheet-actions' }, btns);
    const cancelBtn = () => button('Cancelar', { variant: 'btn-ghost', onClick: () => close(undefined) });

    function intro() {
      stage = 'intro';
      statusLine.textContent = '';
      const nameField = field({ id: 'ra-name', label: 'Nome deste aparelho (aparece no computador)', value: defaultPhoneName(ctx), autocomplete: 'off' });
      const go = button('Pedir autorização', { variant: 'btn-primary', type: 'submit' });
      const form = h('form', { novalidate: true }, [
        h('p', { class: 'muted', text: `Faça isto com você em frente a ${d.name}. Ele vai mostrar um código na tela; você digita aqui. Depois disso, este aparelho entra sem ninguém aprovar, até você revogar no computador.` }),
        nameField,
        actions(cancelBtn(), go),
      ]);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = $('ra-name').value.trim();
        if (!name) return showFieldError('ra-name', 'Dê um nome para reconhecer este aparelho no computador.');
        setBusy(go, true, 'Enviando…');
        try {
          ({ request } = await api.remoteAuthStart(d.id, { name }));
          waiting();
          startPolling();
        } catch (err) {
          setBusy(go, false);
          showFieldError('ra-name', apiMessage(err));
        }
      });
      body.replaceChildren(form);
    }

    function waiting() {
      stage = 'waiting';
      statusLine.textContent = REMOTE_AUTH.pending;
      body.replaceChildren(h('div', { class: 'progress-wait' }, [h('span', { class: 'spinner', 'aria-hidden': 'true' })]), actions(cancelBtn()));
    }

    function codeForm() {
      stage = 'code';
      statusLine.textContent = REMOTE_AUTH.showing;
      const codeField = field({ id: 'ra-code', label: 'Código mostrado no computador', placeholder: 'ABCDE-FGHJK', autocomplete: 'one-time-code', hint: '10 letras e números. Só funciona uma vez.' });
      const input = codeField.querySelector('input');
      input.setAttribute('autocapitalize', 'characters');
      input.setAttribute('spellcheck', 'false');
      input.maxLength = 13;
      const go = button('Autorizar', { variant: 'btn-primary', type: 'submit' });
      const form = h('form', { novalidate: true }, [codeField, actions(cancelBtn(), go)]);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const code = normalizeAuthCode($('ra-code').value);
        if (!AUTH_CODE_PATTERN.test(code)) return showFieldError('ra-code', 'Confira o código: são 10 caracteres, sem 0, O, 1, I ou L.');
        showFieldError('ra-code', '');
        setBusy(go, true, 'Conferindo…');
        try {
          pair ??= await generateKeyPair();
          const mac = await authMac(code, { deviceId: request.remoteDeviceId, publicKey: pair.publicKey, name: request.name });
          const { request: next } = await api.remoteAuthComplete(request.id, { publicKey: pair.publicKey, mac });
          update(next);
        } catch (err) {
          setBusy(go, false);
          showFieldError('ra-code', apiMessage(err));
        }
      });
      body.replaceChildren(form);
      input.focus();
    }

    async function approved() {
      stage = 'done';
      saved = {
        remoteDeviceId: request.remoteDeviceId, panelDeviceId: d.id, techId: pair.techId, publicKey: pair.publicKey,
        privateKey: pair.privateKey, name: request.name, deviceName: d.name, createdAt: Date.now(),
      };
      try {
        await saveRemoteKey(saved);
      } catch {
        saved = null;
        statusLine.textContent = 'O computador autorizou, mas este navegador não conseguiu guardar a chave (navegação privada?). Revogue no computador e tente em uma janela normal.';
        body.replaceChildren(actions(button('Fechar', { onClick: () => close(undefined) })));
        return;
      }
      statusLine.textContent = REMOTE_AUTH.approved;
      body.replaceChildren(
        h('p', { class: 'muted', text: 'Pronto. Ao acessar, o computador mostra o aviso de acesso e você pode encerrar quando quiser. Para revogar: Ajustes › Acessar computador sem supervisão, no computador.' }),
        actions(
          button('Fechar', { variant: 'btn-ghost', onClick: () => close(saved) }),
          h('a', { class: 'btn btn-primary', href: accessUrl(request.remoteDeviceId) }, [icon('i-remote'), h('span', { text: 'Acessar agora' })]),
        ),
      );
    }

    function failed(status) {
      stage = 'failed';
      statusLine.textContent = REMOTE_AUTH[status] ?? REMOTE_AUTH.failed;
      body.replaceChildren(actions(cancelBtn(), button('Tentar de novo', { variant: 'btn-primary', onClick: () => { request = null; pair = null; intro(); } })));
    }

    function update(next) {
      if (!request || next.id !== request.id || stage === 'done' || stage === 'failed') return;
      request = { ...request, ...next };
      if (next.status === 'showing' && stage === 'waiting') return codeForm();
      if (next.status === 'verifying') statusLine.textContent = REMOTE_AUTH.verifying;
      if (next.status === 'approved' && pair) return approved();
      if (finalStates.has(next.status) && next.status !== 'approved') failed(next.status);
    }
    onStatus = update;

    // Se o canal ao vivo cair, consulta de tempos em tempos.
    function startPolling() {
      clearInterval(poll);
      poll = setInterval(async () => {
        if (!request || stage === 'done' || stage === 'failed') return clearInterval(poll);
        try {
          update((await api.remoteAuth(request.id)).request);
        } catch {
          // tenta de novo no próximo ciclo
        }
      }, 3000);
    }

    intro();
    return [h('h2', { id: 'sheet-title', text: `Autorizar este aparelho em ${d.name}` }), statusLine, body];
  });

  await result;
  clearInterval(poll);
  window.removeEventListener('ponte:remote-auth', listener);
  // Fechou no meio do caminho: avisa o computador para tirar o código da tela.
  if (request && !saved) api.remoteAuthCancel(request.id).catch(() => {});
  if (saved) toast('Aparelho autorizado.', 'success');
  return saved;
}

export function remote(ctx) {
  const list = h('div');
  let keys = new Map();
  const root = h('section', { class: 'screen', 'aria-labelledby': 'remote-title' }, [
    h('header', { class: 'page-head' }, [h('div', {}, [h('h1', { id: 'remote-title', text: 'Acesso remoto' }), h('p', { class: 'page-sub', text: 'Tela, teclado e mouse, cifrados de ponta a ponta.' })])]),
    h('div', { class: 'section' }, [h('div', { class: 'section-head' }, [h('h2', { text: 'Seus computadores' })]), list]),
    h('div', { class: 'section card' }, [
      h('div', { class: 'device-head' }, [h('span', { class: 'device-icon', dataset: { state: 'online' } }, icon('i-remote')), h('span', { class: 'device-title' }, [h('strong', { text: 'Sessão com convite' }), h('span', { class: 'device-meta', text: 'Para ajudar alguém: a pessoa gera um convite no computador dela e aprova o acesso.' })])]),
      h('div', { class: 'actions' }, [h('a', { class: 'action', href: '/#prestar' }, [icon('i-remote'), h('span', { text: 'Conectar com convite' })])]),
    ]),
    h('div', { class: 'banner section' }, [icon('i-info'), h('span', { text: 'Como é protegido: cada aparelho é autorizado no próprio computador, com um código que só aparece na tela dele. A chave fica neste navegador e não pode ser copiada; o servidor só aproxima os dois e não consegue entrar sozinho. O computador sempre mostra o aviso de acesso, e você revoga quando quiser.' })]),
  ]);
  function render() {
    if (!ctx.store.loaded) return list.replaceChildren(skeleton('skeleton-card'));
    const all = ctx.store.deviceList();
    if (!all.length) return list.replaceChildren(h('p', { class: 'muted', text: 'Nenhum computador vinculado.' }));
    list.replaceChildren(...all.map((d) => h('article', { class: 'card', 'aria-label': d.name }, [
      h('a', { class: 'card-link', href: `#/dispositivo/${d.id}`, 'aria-label': `Abrir ${d.name}` }, deviceHeader(d, { link: true })),
      remoteAccess(ctx, d, keys, render),
    ])));
  }
  loadKeys().then((k) => {
    keys = k;
    render();
  });
  ctx.onChange(render);
  render();
  return root;
}

/* ================= Automações ================= */

const HERE_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const WEEKDAY_NAMES = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
const AUTOMATION_HINT = {
  shutdown: 'O computador mostra um aviso 2 minutos antes; quem estiver nele pode cancelar.',
  restart: 'O computador mostra um aviso 2 minutos antes; quem estiver nele pode cancelar.',
  sleep: 'Para ligar de novo à distância, o Wake-on-LAN precisa estar configurado.',
  lock: 'Bloqueia a tela; nada é fechado e ninguém perde trabalho.',
  wake: 'Precisa do Wake-on-LAN configurado e de outro computador seu ligado na mesma rede.',
};

const nextRunText = (a) => {
  if (!a.enabled) return 'Pausada';
  if (!a.nextRunAt) return 'Sem próxima execução';
  const when = new Date(a.nextRunAt).toLocaleString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `Próxima: ${when}`;
};

// Aviso quando a automação não vai conseguir rodar do jeito que está (sem esconder o problema).
function automationWarning(d, action) {
  if (!d) return null;
  if (action === 'wake') return d.network?.wolEnabled && d.network?.macAddress ? null : 'Wake-on-LAN ainda não configurado neste computador.';
  if (!d.capabilities?.power?.includes(action)) return `${ACTION[action].label} ainda não foi liberado no próprio computador (Ponte › Ajustes › Painel Ponte). Até lá, a automação é recusada.`;
  return null;
}

function automationCard(ctx, a) {
  const d = ctx.store.devices.get(a.deviceId);
  const info = ACTION[a.action];
  const result = automationResult(a);
  const warning = a.enabled ? automationWarning(d, a.action) : null;
  const toggle = h('input', { type: 'checkbox', class: 'switch', role: 'switch', checked: a.enabled, 'aria-label': `${a.name}: ${a.enabled ? 'ativa' : 'pausada'}` });
  toggle.addEventListener('change', async () => {
    toggle.disabled = true;
    try {
      await api.updateAutomation(a.id, { enabled: toggle.checked });
      toast(toggle.checked ? 'Automação ativada.' : 'Automação pausada.', 'success');
    } catch (err) {
      toggle.checked = !toggle.checked;
      toast(apiMessage(err), 'danger');
    } finally {
      toggle.disabled = false;
    }
  });
  const tzNote = a.timezone !== HERE_TZ ? ` (${a.timezone})` : '';
  return h('article', { class: 'card automation', 'aria-label': a.name, dataset: { enabled: String(a.enabled) } }, [
    h('div', { class: 'device-head' }, [
      h('span', { class: 'device-icon', dataset: { state: a.enabled ? 'online' : 'offline' } }, icon(info.icon)),
      h('span', { class: 'device-title' }, [
        h('strong', { text: a.name }),
        h('span', { class: 'device-meta', text: `${info.label} · ${d?.name ?? 'Computador removido'}` }),
      ]),
      toggle,
    ]),
    h('div', { class: 'automation-when' }, [
      h('span', { class: 'automation-time', text: a.time }),
      h('span', { class: 'muted', text: `${describeDays(a.days)}${tzNote}` }),
    ]),
    h('p', { class: 'caption automation-next', text: nextRunText(a) }),
    result ? h('p', { class: 'caption', dataset: { tone: result.tone }, text: result.text }) : null,
    warning ? h('div', { class: 'banner', dataset: { tone: 'warning' } }, [icon('i-alert'), h('span', { text: warning })]) : null,
    h('div', { class: 'automation-actions' }, [
      button('Editar', { variant: 'btn-ghost btn-sm', iconName: 'i-edit', onClick: () => automationSheet(ctx, a) }),
      button('Apagar', { variant: 'btn-ghost btn-sm', iconName: 'i-trash', onClick: () => removeAutomation(a) }),
    ]),
  ]);
}

async function removeAutomation(a) {
  const ok = await confirmDialog({ title: `Apagar "${a.name}"?`, text: 'Ela deixa de rodar na hora. O histórico das execuções continua guardado.', confirmLabel: 'Apagar', destructive: true });
  if (!ok) return;
  try {
    await api.removeAutomation(a.id);
    toast('Automação apagada.', 'success');
  } catch (err) {
    toast(apiMessage(err), 'danger');
  }
}

// Criar (sem `current`) ou editar uma automação. O computador não muda numa edição.
async function automationSheet(ctx, current = null) {
  const devices = ctx.store.deviceList();
  const editing = Boolean(current);
  const state = {
    deviceId: current?.deviceId ?? devices.find((d) => d.agentConnected)?.id ?? devices[0]?.id,
    action: current?.action ?? 'shutdown',
    days: new Set(current?.days ?? [1, 2, 3, 4, 5]),
  };
  const saved = await openSheet((close) => {
    const deviceSelect = h('select', { id: 'auto-device', class: 'select', disabled: editing },
      devices.map((d) => h('option', { value: d.id, text: d.name, selected: d.id === state.deviceId })));
    const actionSelect = h('select', { id: 'auto-action', class: 'select' },
      AUTOMATION_ACTIONS.map((act) => h('option', { value: act, text: ACTION[act].label, selected: act === state.action })));
    const timeInput = h('input', { id: 'auto-time', type: 'time', class: 'input', value: current?.time ?? '23:00', required: true, 'aria-describedby': 'auto-time-err' });
    const nameInput = h('input', { id: 'auto-name', class: 'input', value: current?.name ?? '', maxLength: 64, autocomplete: 'off', placeholder: 'Ex.: Desligar à noite' });
    const hint = h('p', { class: 'field-hint', id: 'auto-action-hint' });
    const warn = h('div', { class: 'banner', dataset: { tone: 'warning' }, hidden: true });
    const consent = h('input', { type: 'checkbox', id: 'auto-consent', class: 'switch' });
    const consentText = h('label', { for: 'auto-consent' });
    const consentRow = h('div', { class: 'switch-row' }, [consent, consentText]);
    const formError = h('p', { class: 'field-error', role: 'alert' });
    const chips = h('div', { class: 'chips', role: 'group', 'aria-labelledby': 'auto-days-label' },
      [1, 2, 3, 4, 5, 6, 0].map((day) => {
        const chip = h('button', {
          type: 'button', class: 'chip', text: WEEKDAYS[day].charAt(0).toUpperCase() + WEEKDAYS[day].slice(1),
          'aria-pressed': String(state.days.has(day)), 'aria-label': WEEKDAY_NAMES[day], dataset: { day: String(day) },
        });
        chip.addEventListener('click', () => {
          if (state.days.has(day)) state.days.delete(day);
          else state.days.add(day);
          chip.setAttribute('aria-pressed', String(state.days.has(day)));
          refresh();
        });
        return chip;
      }));
    const daysSummary = h('p', { class: 'field-hint' });
    const tz = current?.timezone ?? HERE_TZ;

    // Confirmação explícita só quando a ação é destrutiva e é nova (criar ou trocar a ação).
    const needsConsent = () => ACTION_INFO[state.action]?.destructive && (!editing || state.action !== current.action);
    function refresh() {
      state.deviceId = deviceSelect.value;
      state.action = actionSelect.value;
      hint.textContent = AUTOMATION_HINT[state.action];
      const w = automationWarning(ctx.store.devices.get(state.deviceId), state.action);
      warn.hidden = !w;
      warn.replaceChildren(icon('i-alert'), h('span', { text: w ?? '' }));
      daysSummary.textContent = state.days.size ? describeDays([...state.days]) : 'Escolha pelo menos um dia.';
      consentRow.hidden = !needsConsent();
      const device = ctx.store.devices.get(state.deviceId)?.name ?? 'o computador';
      consentText.textContent = `Entendo que ${device} vai ${ACTION[state.action].verb} sozinho nesse horário, mesmo com alguém usando.`;
    }
    deviceSelect.addEventListener('change', refresh);
    actionSelect.addEventListener('change', () => {
      consent.checked = false;
      refresh();
    });
    refresh();

    const submit = button(editing ? 'Salvar' : 'Criar automação', { type: 'submit', variant: 'btn-primary' });
    const form = h('form', { novalidate: true }, [
      h('h2', { id: 'sheet-title', text: editing ? 'Editar automação' : 'Nova automação' }),
      h('div', { class: 'field' }, [h('label', { for: 'auto-device', text: 'Computador' }), deviceSelect]),
      h('div', { class: 'field' }, [h('label', { for: 'auto-action', text: 'O que fazer' }), actionSelect, hint]),
      warn,
      h('div', { class: 'field' }, [
        h('label', { for: 'auto-time', text: 'Horário' }), timeInput,
        h('p', { class: 'field-hint', text: `Fuso: ${tz}${tz === HERE_TZ ? ' (deste aparelho)' : ''}` }),
        h('p', { class: 'field-error', id: 'auto-time-err' }),
      ]),
      h('div', { class: 'field' }, [h('span', { class: 'field-label', id: 'auto-days-label', text: 'Dias' }), chips, daysSummary]),
      h('div', { class: 'field' }, [h('label', { for: 'auto-name', text: 'Nome (opcional)' }), nameInput]),
      consentRow,
      formError,
      h('div', { class: 'sheet-actions' }, [button('Cancelar', { variant: 'btn-ghost', onClick: () => close(null) }), submit]),
    ]);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      formError.textContent = '';
      showFieldError('auto-time', '');
      if (!/^\d{2}:\d{2}$/.test(timeInput.value)) return showFieldError('auto-time', API_ERROR.invalid_time);
      if (!state.days.size) return (formError.textContent = API_ERROR.invalid_days);
      if (needsConsent() && !consent.checked) {
        formError.textContent = 'Marque a confirmação acima para agendar esta ação.';
        return consent.focus();
      }
      const name = nameInput.value.trim() || `${ACTION[state.action].label} às ${timeInput.value}`;
      const body = { name, action: state.action, time: timeInput.value, days: [...state.days], timezone: tz, confirm: needsConsent() ? true : undefined };
      setBusy(submit, true);
      try {
        const res = editing ? await api.updateAutomation(current.id, body) : await api.createAutomation({ ...body, deviceId: state.deviceId });
        close(res.automation);
      } catch (err) {
        formError.textContent = apiMessage(err);
      } finally {
        setBusy(submit, false);
      }
    });
    return form;
  });
  if (saved) toast(editing ? 'Automação salva.' : 'Automação criada.', 'success');
}

export function automations(ctx) {
  const list = h('div');
  const add = button('Nova', { variant: 'btn-primary btn-sm', iconName: 'i-plus', onClick: () => automationSheet(ctx) });
  const root = h('section', { class: 'screen', 'aria-labelledby': 'auto-title' }, [
    h('header', { class: 'page-head' }, [
      h('div', {}, [h('h1', { id: 'auto-title', text: 'Automações' }), h('p', { class: 'page-sub', text: 'Ações de energia em horários fixos.' })]),
      add,
    ]),
    list,
    h('div', { class: 'banner section' }, [icon('i-info'), h('span', { text: 'Como funciona: no horário, o servidor envia um comando comum ao computador, que segue as mesmas regras de um toque seu (ação liberada no PC, aviso na tela, histórico). Desligar e reiniciar avisam 2 minutos antes. Se o servidor estiver fora do ar no horário, a automação é pulada, nunca executada horas depois.' })]),
  ]);
  let failed = null;
  function render() {
    add.disabled = !ctx.store.loaded || !ctx.store.devices.size;
    if (failed) return list.replaceChildren(errorState(apiMessage(failed), load));
    if (!ctx.store.automations || !ctx.store.loaded) return list.replaceChildren(skeleton('skeleton-card'));
    const all = ctx.store.automationList();
    if (!ctx.store.devices.size && !all.length) {
      return list.replaceChildren(emptyState({ iconName: 'i-zap', title: 'Vincule um computador primeiro', text: 'As automações agem nos computadores da sua conta.', action: h('a', { class: 'btn btn-primary', href: '#/dispositivos', text: 'Ver dispositivos' }) }));
    }
    if (!all.length) {
      return list.replaceChildren(emptyState({
        iconName: 'i-zap', title: 'Nenhuma automação',
        text: 'Ex.: desligar o computador do escritório às 23:00 de segunda a sexta, ou bloquear a tela no fim do expediente.',
        action: button('Criar automação', { variant: 'btn-primary', iconName: 'i-plus', onClick: () => automationSheet(ctx) }),
      }));
    }
    list.replaceChildren(...all.map((a) => automationCard(ctx, a)));
  }
  async function load() {
    failed = null;
    render();
    try {
      await ctx.store.loadAutomations();
    } catch (err) {
      failed = err;
      render();
    }
  }
  ctx.onChange(render);
  load();
  // O texto "Última: enviada há X min" envelhece: atualiza a cada minuto enquanto a tela está aberta.
  const tick = setInterval(() => (root.isConnected ? render() : clearInterval(tick)), 60_000);
  return root;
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
