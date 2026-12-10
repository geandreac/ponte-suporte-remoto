// Painel Ponte (PWA): estado, rotas, tempo real e service worker.

import { api, connectLive } from './api.js';
import { ACTION, COMMAND_ERROR, eventText } from './format.js';
import { $, toast } from './ui.js';
import {
  authView, automations, device, devices, historyView, home, profile, remote,
} from './views.js';

/* ================= Estado ================= */

const changeListeners = new Set();
const eventListeners = new Set();
let viewScoped = []; // listeners da tela atual (removidos ao trocar de tela)

const store = {
  user: null,
  version: '',
  loaded: false,
  connected: false,
  unread: false,
  devices: new Map(),
  commands: new Map(), // id -> comando
  lastByDevice: new Map(), // deviceId -> id do último comando
  automations: null, // Map id -> automação; null até a tela de Automações carregar
  async loadAutomations() {
    const { automations } = await api.automations();
    this.automations = new Map(automations.map((a) => [a.id, a]));
    emitChange();
  },
  automationList() {
    return [...(this.automations?.values() ?? [])].sort((a, b) => a.time.localeCompare(b.time) || a.createdAt - b.createdAt);
  },
  deviceList() {
    return [...this.devices.values()].sort((a, b) => a.pairedAt - b.pairedAt);
  },
  lastCommand(deviceId) {
    return this.commands.get(this.lastByDevice.get(deviceId)) ?? null;
  },
  trackCommand(cmd) {
    this.commands.set(cmd.id, cmd);
    const current = this.lastCommand(cmd.deviceId);
    if (!current || current.createdAt <= cmd.createdAt) this.lastByDevice.set(cmd.deviceId, cmd.id);
    emitChange();
  },
  markRead() {
    this.unread = false;
    const dot = $('unread-dot');
    if (dot) dot.hidden = true;
  },
};

function emitChange() {
  for (const fn of changeListeners) fn();
}

const ctx = {
  store,
  onChange(fn, { persistent = false } = {}) {
    changeListeners.add(fn);
    const off = () => changeListeners.delete(fn);
    if (!persistent) viewScoped.push(off);
    return off;
  },
  onEvent(fn) {
    eventListeners.add(fn);
    viewScoped.push(() => eventListeners.delete(fn));
  },
  async logout() {
    try {
      await api.logout();
    } catch {
      // mesmo sem resposta, a interface sai
    }
    signedOut();
  },
};

/* ================= Rotas ================= */

const ROUTES = {
  inicio: () => home(ctx),
  dispositivos: () => devices(ctx),
  dispositivo: (id) => device(ctx, id),
  remoto: () => remote(ctx),
  automacoes: () => automations(ctx),
  historico: () => historyView(ctx),
  perfil: () => profile(ctx),
};
const NAV_FOR = { dispositivo: 'dispositivos' };

function route() {
  if (!store.user) return;
  const [, name = 'inicio', arg] = (location.hash || '#/inicio').split('/');
  const key = Object.hasOwn(ROUTES, name) ? name : 'inicio';
  for (const off of viewScoped) off();
  viewScoped = [];
  const view = $('view');
  view.replaceChildren(ROUTES[key](arg && /^\d{9}$/.test(arg) ? arg : undefined));
  const nav = NAV_FOR[key] ?? key;
  for (const a of document.querySelectorAll('[data-route]')) {
    if (a.dataset.route === nav) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  const title = view.querySelector('h1')?.textContent;
  document.title = title ? `${title} · Ponte` : 'Ponte · Painel';
  window.scrollTo(0, 0);
  if (document.activeElement && document.activeElement !== document.body) $('main').focus({ preventScroll: true });
}
window.addEventListener('hashchange', route);

/* ================= Tempo real ================= */

let live = null;
let liveStatus = 'connecting'; // estado do canal /live (a rede do aparelho é verificada à parte)

function setConnection(status = liveStatus) {
  liveStatus = status;
  store.connected = liveStatus === 'online' && navigator.onLine;
  const banner = $('conn-banner');
  const offline = !navigator.onLine;
  banner.hidden = store.connected || !store.loaded;
  $('conn-text').textContent = offline
    ? 'Você está sem internet. O estado pode estar desatualizado e os comandos ficam indisponíveis.'
    : 'Reconectando ao servidor… Os comandos voltam quando a conexão for restabelecida.';
  $('side-status').textContent = store.connected ? 'Conectado em tempo real' : 'Reconectando…';
  emitChange();
}

// Avisos dentro do app para o que muda enquanto o painel está aberto.
const NOTIFY = new Set(['device_online', 'device_offline', 'device_sleeping', 'command_confirmed', 'command_failed', 'command_expired', 'login_failed']);

function onLive(msg) {
  switch (msg.type) {
    case 'snapshot':
      store.devices = new Map(msg.data.devices.map((d) => [d.id, d]));
      store.loaded = true;
      emitChange();
      // Reconectou: as automações podem ter mudado enquanto estava sem conexão.
      if (store.automations) store.loadAutomations().catch(() => {});
      break;
    case 'device':
      store.devices.set(msg.data.id, msg.data);
      emitChange();
      break;
    case 'device-removed':
      store.devices.delete(msg.data.id);
      emitChange();
      break;
    case 'command': {
      const before = store.commands.get(msg.data.id);
      store.trackCommand(msg.data);
      if (before?.status !== msg.data.status && ['failed', 'expired'].includes(msg.data.status)) {
        toast(`${ACTION[msg.data.action]?.label ?? 'Comando'}: ${COMMAND_ERROR[msg.data.error] ?? 'não concluído.'}`, 'danger', 7000);
      }
      break;
    }
    case 'event': {
      for (const fn of eventListeners) fn(msg.data);
      if (NOTIFY.has(msg.data.type)) {
        const t = eventText(msg.data, (id) => store.devices.get(id)?.name);
        if (!['command_failed', 'command_expired'].includes(msg.data.type)) toast([t.label, t.sub].filter(Boolean).join(' — '), t.tone === 'danger' ? 'danger' : t.tone === 'success' ? 'success' : 'info');
        if (!location.hash.startsWith('#/historico')) {
          store.unread = true;
          const dot = $('unread-dot');
          if (dot) dot.hidden = false;
        }
      }
      break;
    }
    case 'automation':
      if (store.automations) {
        store.automations.set(msg.data.id, msg.data);
        emitChange();
      }
      break;
    case 'automation-removed':
      if (store.automations?.delete(msg.data.id)) emitChange();
      break;
    case 'remote-auth':
      // Etapas da autorização de celular: quem estiver acompanhando (a folha aberta) escuta.
      window.dispatchEvent(new CustomEvent('ponte:remote-auth', { detail: msg.data }));
      break;
    case 'signed-out':
      signedOut('Sua sessão foi encerrada em outro dispositivo.');
      break;
    default:
  }
}

/* ================= Sessão ================= */

function showShell(user) {
  store.user = user;
  $('auth').hidden = true;
  $('shell').hidden = false;
  live?.close();
  live = connectLive({
    onMessage: onLive,
    onStatus: (s) => (s === 'signed-out' ? signedOut('Sua sessão expirou. Entre de novo.') : setConnection(s)),
  });
  route();
}

async function showAuth(message) {
  $('shell').hidden = true;
  const auth = $('auth');
  auth.hidden = false;
  let state = { registrationOpen: false };
  try {
    state = await api.state();
  } catch {
    // sem servidor: o formulário mostra o erro ao tentar entrar
  }
  store.version = state.version ?? store.version;
  auth.replaceChildren(authView({ registrationOpen: state.registrationOpen, setupRequired: state.setupRequired, onDone: showShell }));
  if (message) toast(message, 'info', 6000);
}

function signedOut(message) {
  live?.close();
  live = null;
  store.user = null;
  store.loaded = false;
  store.devices.clear();
  store.commands.clear();
  store.lastByDevice.clear();
  store.automations = null;
  showAuth(message);
}

// A rede do aparelho mudou: recalcula (o canal pode ter sobrevivido à queda, ou reconecta sozinho).
window.addEventListener('online', () => setConnection());
window.addEventListener('offline', () => setConnection());

/* ================= Service worker (atualização controlada) ================= */

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  // Só recarrega quando uma versão nova substitui outra (atualização pedida pela pessoa). Na primeira
  // instalação não: recarregar apagaria o que a pessoa está digitando.
  const hadController = Boolean(navigator.serviceWorker.controller);
  try {
    const reg = await navigator.serviceWorker.register('sw.js', { scope: './' });
    const offerUpdate = (worker) => {
      $('update-banner').hidden = false;
      $('btn-update').onclick = () => worker.postMessage('skip-waiting');
    };
    if (reg.waiting && navigator.serviceWorker.controller) offerUpdate(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      worker?.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) offerUpdate(worker);
      });
    });
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloading || !hadController) return;
      reloading = true;
      location.reload();
    });
  } catch {
    // sem service worker: o painel funciona normalmente, só não instala/abre offline
  }
}

/* ================= Instalação (iPhone/iPad) ================= */

// O Safari não mostra aviso automático de instalação: ensina o caminho até a pessoa dispensar.
const INSTALL_HINT_KEY = 'ponte.installHint';
function offerInstallHint() {
  const installed = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  const apple = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (installed || !apple || localStorage.getItem(INSTALL_HINT_KEY) === 'dismissed') return;
  $('install-banner').hidden = false;
  $('btn-install-close').onclick = () => {
    $('install-banner').hidden = true;
    localStorage.setItem(INSTALL_HINT_KEY, 'dismissed');
  };
}

/* ================= Início ================= */

(async function start() {
  registerServiceWorker();
  offerInstallHint();
  // Pede ao navegador para não apagar o IndexedDB (a chave deste aparelho para o acesso remoto)
  // após dias sem uso. Se negar, a conta continua no servidor; só a autorização do aparelho se perde.
  navigator.storage?.persist?.().catch(() => {});
  try {
    const state = await api.state();
    store.version = state.version ?? '';
    if (state.authenticated) return showShell(state.user);
  } catch {
    // servidor inacessível: mostra a tela de entrada com o aviso
  }
  showAuth();
})();
