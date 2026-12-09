// Cliente da API do painel. A sessão fica num cookie HttpOnly (o JavaScript nunca vê o token);
// nada sensível vai para localStorage.

export class ApiError extends Error {
  constructor(code, status, extra = {}) {
    super(code);
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

async function request(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
    });
  } catch {
    throw new ApiError('network', 0);
  }
  let data = {};
  try {
    data = await res.json();
  } catch {
    // resposta sem corpo
  }
  if (!res.ok) throw new ApiError(data.error ?? 'error', res.status, { problems: data.problems });
  return data;
}

// Chave de idempotência: repetir o toque (ou a rede repetir o pedido) não cria outro comando.
export const newKey = () => crypto.randomUUID().replaceAll('-', '');

export const api = {
  state: () => request('GET', '/api/auth/state'),
  register: (body) => request('POST', '/api/auth/register', body),
  login: (body) => request('POST', '/api/auth/login', body),
  logout: () => request('POST', '/api/auth/logout', {}),
  changePassword: (body) => request('POST', '/api/auth/password', body),
  me: () => request('GET', '/api/me'),
  sessions: () => request('GET', '/api/sessions'),
  revokeSession: (id) => request('DELETE', `/api/sessions/${id}`),
  pairingCode: () => request('POST', '/api/pairing-codes', {}),
  devices: () => request('GET', '/api/devices'),
  device: (id) => request('GET', `/api/devices/${id}`),
  updateDevice: (id, body) => request('PATCH', `/api/devices/${id}`, body),
  removeDevice: (id) => request('DELETE', `/api/devices/${id}`),
  command: (id, body) => request('POST', `/api/devices/${id}/commands`, body),
  remoteAuthStart: (id, body) => request('POST', `/api/devices/${id}/remote-auth`, body),
  remoteAuth: (rid) => request('GET', `/api/remote-auth/${rid}`),
  remoteAuthComplete: (rid, body) => request('POST', `/api/remote-auth/${rid}/complete`, body),
  remoteAuthCancel: (rid) => request('DELETE', `/api/remote-auth/${rid}`),
  automations: () => request('GET', '/api/automations'),
  createAutomation: (body) => request('POST', '/api/automations', body),
  updateAutomation: (id, body) => request('PATCH', `/api/automations/${id}`, body),
  removeAutomation: (id) => request('DELETE', `/api/automations/${id}`),
  events: ({ before, deviceId, limit = 40 } = {}) => {
    const q = new URLSearchParams({ limit: String(limit) });
    if (before) q.set('before', String(before));
    if (deviceId) q.set('deviceId', deviceId);
    return request('GET', `/api/events?${q}`);
  },
};

// Canal em tempo real (/live). Reconecta sozinho; avisa a interface do estado da conexão.
export function connectLive({ onMessage, onStatus }) {
  let ws = null;
  let attempt = 0;
  let stopped = false;
  let timer = null;
  const open = () => {
    if (stopped) return;
    onStatus('connecting');
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live`);
    ws.onopen = () => {
      attempt = 0;
      onStatus('online');
    };
    ws.onmessage = (e) => {
      try {
        onMessage(JSON.parse(e.data));
      } catch {
        // mensagem inválida: ignora
      }
    };
    ws.onclose = (e) => {
      if (stopped) return;
      if (e.code === 4401) {
        onStatus('signed-out');
        return;
      }
      onStatus('offline');
      const delay = [1000, 2000, 5000, 10_000, 20_000][Math.min(attempt++, 4)];
      timer = setTimeout(open, delay);
    };
  };
  const retryNow = () => {
    if (ws?.readyState === WebSocket.OPEN || ws?.readyState === WebSocket.CONNECTING) return;
    clearTimeout(timer);
    open();
  };
  window.addEventListener('online', retryNow);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') retryNow();
  });
  open();
  return {
    close() {
      stopped = true;
      clearTimeout(timer);
      ws?.close();
    },
  };
}
