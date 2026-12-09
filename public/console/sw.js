// Service worker do painel.
// - Guarda só o "esqueleto" do app (HTML, CSS, JS, ícones) para abrir rápido e mostrar o aviso
//   de sem conexão. Dados da conta, comandos e o canal em tempo real NUNCA são guardados nem
//   enfileirados: offline, nada é executado depois sem a pessoa pedir de novo.
// - Atualização controlada: a versão nova espera até a pessoa tocar em "Atualizar".

const VERSION = 'ponte-console-v3';
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/console.css',
  'js/app.js',
  'js/api.js',
  'js/ui.js',
  'js/format.js',
  'js/views.js',
  'icons/icon-192.png',
  'icons/apple-touch-icon.png',
  '../favicon.svg',
  '../shared/power.js',
  '../shared/protocol.js',
  '../shared/permissions.js',
  '../shared/password-policy.js',
  '../shared/remote-key.js',
  '../shared/automation.js',
  '../js/remote-keys.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((cache) => cache.addAll(SHELL)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== VERSION) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data === 'skip-waiting') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // API e tempo real: sempre pela rede, nunca do cache.
  if (url.pathname.startsWith('/api/') || url.pathname === '/live') return;
  // Navegação: rede primeiro (versão mais nova), cache se estiver offline.
  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).catch(() => caches.match('index.html')));
    return;
  }
  // Arquivos do app: cache primeiro, atualizando em segundo plano.
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const cached = await cache.match(event.request);
    const network = fetch(event.request).then((res) => {
      if (res.ok) cache.put(event.request, res.clone());
      return res;
    }).catch(() => cached);
    return cached ?? network;
  })());
});
