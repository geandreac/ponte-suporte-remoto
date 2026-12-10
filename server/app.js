import { readFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuditLog } from './audit-log.js';
import { createIceProvider } from './ice.js';
import { SessionStore } from './session-store.js';
import { attachSignaling, clientIp } from './signaling.js';
import { createApi } from './api.js';
import { createLive } from './live.js';
import { createPlatform } from './platform.js';
import { createAutomations } from './automations.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MOUNTS = [
  { prefix: '/shared/', dir: join(ROOT, 'shared') },
  { prefix: '/', dir: join(ROOT, 'public') },
];

export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

export function securityHeaders({ tls, connectSrc = ["'self'"] }) {
  const headers = {
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data: blob:",
      "media-src 'self' blob:",
      `connect-src ${connectSrc.join(' ')}`,
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'display-capture=(self), camera=(), microphone=(), geolocation=(), payment=()',
    'X-Frame-Options': 'DENY',
  };
  if (tls) headers['Strict-Transport-Security'] = 'max-age=31536000';
  return headers;
}

export function resolveStaticPath(urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  if (decoded.endsWith('/')) decoded += 'index.html'; // pastas servem o próprio index.html (ex.: /console/)
  for (const { prefix, dir } of MOUNTS) {
    if (!decoded.startsWith(prefix)) continue;
    const full = normalize(join(dir, decoded.slice(prefix.length)));
    return full.startsWith(dir + sep) ? full : null;
  }
  return null;
}

function createRequestHandler({ tls, getApi }) {
  const baseHeaders = securityHeaders({ tls });
  return async (req, res) => {
    const reply = (status, body, headers = {}) => {
      res.writeHead(status, { ...baseHeaders, ...headers });
      res.end(body);
    };
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    const api = getApi();
    if (api && pathname.startsWith('/api/')) return api.handle(req, res, baseHeaders);
    if (req.method !== 'GET' && req.method !== 'HEAD') return reply(405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
    if (pathname === '/healthz') return reply(200, 'ok', { 'Content-Type': 'text/plain' });
    // Sem a barra final, os caminhos relativos do painel (css/, js/) quebrariam: redireciona.
    if (pathname === '/console') return reply(301, undefined, { Location: '/console/' });
    const file = resolveStaticPath(pathname);
    const type = file && MIME[extname(file)];
    if (!type) return reply(404, 'Not Found', { 'Content-Type': 'text/plain' });
    try {
      const body = await readFile(file);
      reply(200, req.method === 'HEAD' ? undefined : body, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    } catch {
      reply(404, 'Not Found', { 'Content-Type': 'text/plain' });
    }
  };
}

// `db` (opcional): banco aberto por openDatabase(). Com ele, a plataforma de gerenciamento
// (contas, computadores, comandos, painel) fica ativa. Sem ele (ex.: servidor embutido no app de
// computador), o servidor faz só a sinalização, como antes.
export function createApp(config, { now = Date.now, auditWrite, db = null } = {}) {
  const tls = Boolean(config.tlsCertFile && config.tlsKeyFile);
  let api = null;
  const handler = createRequestHandler({ tls, getApi: () => api });
  const server = tls
    ? createHttpsServer({ cert: readFileSync(config.tlsCertFile), key: readFileSync(config.tlsKeyFile) }, handler)
    : createHttpServer(handler);

  const store = new SessionStore({
    now,
    inviteTtlMs: config.inviteTtlMs,
    joinRequestTtlMs: config.joinRequestTtlMs,
    graceMs: config.graceMs,
    maxSessionMs: config.maxSessionMs,
    maxFailedAttempts: config.maxFailedAttempts,
  });
  const audit = createAuditLog({ write: auditWrite, file: config.auditLogFile, now });
  const ice = createIceProvider({ ...config, now });
  const platform = db ? createPlatform({ db, now, audit, options: config.platform }) : null;
  const automations = platform ? createAutomations({ db, platform, now, audit }) : null;
  let live = null;
  if (platform) {
    api = createApi({
      platform, automations, config, secure: tls || config.trustProxy, now, clientIp: (req) => clientIp(req, config.trustProxy),
    });
    live = createLive({ platform, api, config });
  }
  const signaling = attachSignaling({
    server, store, ice, audit, config, now, platform, upgradeRoutes: live ? { '/live': live.upgrade } : {},
  });
  const sweeper = platform ? setInterval(() => platform.sweep(), 60 * 60_000) : null;
  sweeper?.unref?.();
  platform?.sweep();
  // Agenda das automações: confere a cada 20 s (atraso máximo pequeno, custo desprezível).
  const scheduler = automations ? setInterval(() => automations.runDue(), 20_000) : null;
  scheduler?.unref?.();

  return {
    server,
    store,
    signaling,
    tls,
    ice,
    platform,
    automations,
    listen() {
      return new Promise((resolve) => server.listen(config.port, config.host, () => resolve(server.address())));
    },
    close() {
      signaling.close();
      live?.close();
      clearInterval(sweeper);
      clearInterval(scheduler);
      platform?.close();
      audit.close();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
