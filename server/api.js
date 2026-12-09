// API HTTP JSON do painel (/api/*). Só traduz HTTP <-> regras de negócio (server/platform.js).
//
// Segurança:
// - Sessão por cookie HttpOnly + SameSite=Strict (+ Secure e prefixo __Host- com HTTPS). O token
//   nunca fica acessível ao JavaScript da página nem em localStorage.
// - CSRF: toda requisição que muda estado exige Origin do próprio site e corpo JSON.
// - Limites por IP e por conta; corpo de no máximo 16 KB; respostas sem cache.

import { readFileSync } from 'node:fs';
import { ACTION_INFO } from '../shared/power.js';
import { isOriginAllowed } from './signaling.js';
import { createRateLimiter } from './rate-limiter.js';

const MAX_BODY = 16 * 1024;
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '';
  } catch {
    return '';
  }
})();

const STATUS = {
  unauthorized: 401, invalid_login: 401, registration_closed: 403, forbidden_origin: 403, not_found: 404,
  method_not_allowed: 405, email_taken: 409, idempotency_conflict: 409, request_closed: 409, too_many_automations: 409, request_not_ready: 409, internal_error: 500, payload_too_large: 413, unsupported_media_type: 415, rate_limited: 429,
};

export function cookieName(secure) {
  return secure ? '__Host-ponte_sid' : 'ponte_sid';
}

export function readCookie(req, name) {
  const header = req.headers.cookie;
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

// Rótulo legível do navegador ("iPhone · Safari"), guardado no lugar do User-Agent completo.
export function deviceLabel(ua = '') {
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Navegador';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari' : '';
  return browser ? `${os} · ${browser}` : os;
}

function readJson(req) {
  return new Promise((resolve) => {
    const type = req.headers['content-type'] ?? '';
    if (!/^application\/json\b/i.test(type)) return resolve({ error: 'unsupported_media_type' });
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        resolve({ error: 'payload_too_large' });
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        resolve(value && typeof value === 'object' && !Array.isArray(value) ? { value } : { error: 'invalid_message' });
      } catch {
        resolve({ error: 'invalid_message' });
      }
    });
    req.on('error', () => resolve({ error: 'invalid_message' }));
  });
}

export function createApi({ platform, automations = null, config, secure, now = Date.now, clientIp }) {
  const name = cookieName(secure);
  const limits = {
    ip: createRateLimiter({ capacity: 300, refillPerSecond: 10, now }),
    login: createRateLimiter({ capacity: 10, refillPerSecond: 1 / 30, now }),
    loginAccount: createRateLimiter({ capacity: 5, refillPerSecond: 1 / 60, now }),
    register: createRateLimiter({ capacity: 5, refillPerSecond: 1 / 300, now }),
    command: createRateLimiter({ capacity: 20, refillPerSecond: 1 / 6, now }),
    pairing: createRateLimiter({ capacity: 10, refillPerSecond: 1 / 60, now }),
    remoteAuth: createRateLimiter({ capacity: 6, refillPerSecond: 1 / 60, now }),
    automation: createRateLimiter({ capacity: 30, refillPerSecond: 1 / 10, now }),
    ...config.apiRateLimits,
  };

  const setCookie = (token, maxAgeMs) => [
    `${name}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${Math.floor(maxAgeMs / 1000)}`, ...(secure ? ['Secure'] : []),
  ].join('; ');
  const clearCookie = () => `${name}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;

  const routes = [];
  const route = (method, pattern, handler, { auth = true } = {}) => routes.push({ method, pattern, handler, auth });

  route('GET', /^\/api\/auth\/state$/, ({ session }) => ({
    registrationOpen: platform.registrationOpen(), setupRequired: platform.setupRequired(),
    authenticated: Boolean(session), user: session?.user ?? null, version: VERSION,
  }), { auth: false });

  route('POST', /^\/api\/auth\/register$/, async ({ body, ip }) => {
    if (!limits.register.take(ip)) return { error: 'rate_limited' };
    return platform.register(body);
  }, { auth: false });

  route('POST', /^\/api\/auth\/login$/, async ({ body, ip, req, reply }) => {
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!limits.login.take(ip) || !limits.loginAccount.take(email)) return { error: 'rate_limited' };
    const result = await platform.login({ email, password: body.password, label: deviceLabel(req.headers['user-agent']) });
    if (!result.ok) return result;
    reply.headers['Set-Cookie'] = setCookie(result.token, result.maxAgeMs);
    return { ok: true, user: result.user };
  }, { auth: false });

  route('POST', /^\/api\/auth\/logout$/, ({ session, reply }) => {
    platform.logout(session.sessionId);
    reply.headers['Set-Cookie'] = clearCookie();
    return { ok: true };
  });

  route('POST', /^\/api\/auth\/password$/, ({ session, body }) => platform.changePassword(session.user.id, body));

  route('GET', /^\/api\/me$/, ({ session }) => ({ user: session.user, summary: platform.summary(session.user.id) }));
  route('GET', /^\/api\/sessions$/, ({ session }) => ({ sessions: platform.listSessions(session.user.id, session.sessionId) }));
  route('DELETE', /^\/api\/sessions\/([0-9a-f]{16})$/, ({ session, params }) => platform.revokeSession(session.user.id, params[0]));

  route('POST', /^\/api\/pairing-codes$/, ({ session }) => {
    if (!limits.pairing.take(session.user.id)) return { error: 'rate_limited' };
    return platform.createPairingCode(session.user.id);
  });

  route('GET', /^\/api\/devices$/, ({ session }) => ({ devices: platform.listDevices(session.user.id) }));
  route('GET', /^\/api\/devices\/(\d{9})$/, ({ session, params }) => {
    const device = platform.getDevice(session.user.id, params[0]);
    return device ? { device, commands: platform.listCommands(session.user.id, params[0]) } : { error: 'not_found' };
  });
  route('PATCH', /^\/api\/devices\/(\d{9})$/, ({ session, params, body }) => platform.updateDevice(session.user.id, params[0], {
    name: body.name, macAddress: body.macAddress, broadcastAddress: body.broadcastAddress, wolEnabled: body.wolEnabled,
  }));
  route('DELETE', /^\/api\/devices\/(\d{9})$/, ({ session, params }) => platform.removeDevice(session.user.id, params[0]));

  route('POST', /^\/api\/devices\/(\d{9})\/commands$/, ({ session, params, body }) => {
    if (!limits.command.take(session.user.id)) return { error: 'rate_limited' };
    // Ações destrutivas exigem confirmação explícita também aqui, não só na interface.
    if (ACTION_INFO[body.action]?.destructive && body.confirm !== true) return { error: 'confirmation_required' };
    return platform.createCommand(session.user.id, params[0], {
      action: body.action, idempotencyKey: body.idempotencyKey, reason: body.reason,
      delaySeconds: Number.isInteger(body.delaySeconds) ? body.delaySeconds : undefined,
    });
  });
  route('GET', /^\/api\/commands\/([0-9a-f-]{36})$/, ({ session, params }) => {
    const command = platform.getCommand(session.user.id, params[0]);
    return command ? { command } : { error: 'not_found' };
  });

  // Autorizar este celular a acessar um computador (o código aparece só na tela do computador).
  route('POST', /^\/api\/devices\/(\d{9})\/remote-auth$/, ({ session, params, body }) => {
    if (!limits.remoteAuth.take(session.user.id)) return { error: 'rate_limited' };
    return platform.startRemoteAuth(session.user.id, params[0], { name: body.name });
  });
  route('GET', /^\/api\/remote-auth\/([0-9a-f-]{36})$/, ({ session, params }) => platform.getRemoteAuth(session.user.id, params[0]));
  route('POST', /^\/api\/remote-auth\/([0-9a-f-]{36})\/complete$/, ({ session, params, body }) => (
    platform.completeRemoteAuth(session.user.id, params[0], { publicKey: body.publicKey, mac: body.mac })));
  route('DELETE', /^\/api\/remote-auth\/([0-9a-f-]{36})$/, ({ session, params }) => platform.cancelRemoteAuth(session.user.id, params[0]));

  // Automações (ações de energia agendadas).
  if (automations) {
    route('GET', /^\/api\/automations$/, ({ session }) => ({ automations: automations.list(session.user.id) }));
    route('POST', /^\/api\/automations$/, ({ session, body }) => {
      if (!limits.automation.take(session.user.id)) return { error: 'rate_limited' };
      return automations.create(session.user.id, body);
    });
    route('PATCH', /^\/api\/automations\/([0-9a-f-]{36})$/, ({ session, params, body }) => {
      if (!limits.automation.take(session.user.id)) return { error: 'rate_limited' };
      return automations.update(session.user.id, params[0], body);
    });
    route('DELETE', /^\/api\/automations\/([0-9a-f-]{36})$/, ({ session, params }) => automations.remove(session.user.id, params[0]));
  }

  route('GET', /^\/api\/events$/, ({ session, query }) => ({
    events: platform.listEvents(session.user.id, {
      before: /^\d+$/.test(query.get('before') ?? '') ? Number(query.get('before')) : null,
      limit: query.get('limit'),
      deviceId: /^\d{9}$/.test(query.get('deviceId') ?? '') ? query.get('deviceId') : null,
    }),
  }));

  function sessionFor(req) {
    return platform.authenticate(readCookie(req, name));
  }

  async function handle(req, res, baseHeaders) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const ip = clientIp(req);
    const reply = { headers: { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } };
    const send = (status, data) => {
      res.writeHead(status, reply.headers);
      res.end(JSON.stringify(data));
    };
    const error = (code, extra = {}) => send(STATUS[code] ?? 400, { error: code, ...extra });

    if (!limits.ip.take(ip)) return error('rate_limited');
    const match = routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
    if (!match) return error(routes.some((r) => r.pattern.test(url.pathname)) ? 'method_not_allowed' : 'not_found');
    const changes = req.method !== 'GET';
    if (changes && !isOriginAllowed(req, config.allowedOrigins)) return error('forbidden_origin');
    const session = sessionFor(req);
    if (match.auth && !session) return error('unauthorized');
    let body = {};
    if (changes && req.method !== 'DELETE') {
      const parsed = await readJson(req);
      if (parsed.error) return error(parsed.error);
      body = parsed.value;
    }
    try {
      const result = await match.handler({
        req, ip, session, body, reply, params: match.pattern.exec(url.pathname).slice(1), query: url.searchParams,
      });
      if (result?.error) return error(result.error, result.problems ? { problems: result.problems } : {});
      const { ok, ...data } = result ?? {};
      return send(200, data);
    } catch (err) {
      console.error('Erro na API:', err?.message);
      return error('internal_error');
    }
  }

  return { handle, sessionFor, cookieName: name };
}
