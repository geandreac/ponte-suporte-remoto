// Regras dos comandos de energia, usadas pelo servidor, pelo agente e pela interface.
//
// A lista de ações é FECHADA: nada de comandos arbitrários. O agente recusa qualquer ação fora
// dela, mesmo que o servidor peça.

export const POWER_ACTIONS = Object.freeze(['shutdown', 'restart', 'sleep', 'lock', 'cancel_shutdown', 'wake']);

export const ACTION_INFO = Object.freeze({
  shutdown: { label: 'Desligar', destructive: true, needsAgent: true },
  restart: { label: 'Reiniciar', destructive: true, needsAgent: true },
  sleep: { label: 'Suspender', destructive: true, needsAgent: true },
  lock: { label: 'Bloquear tela', destructive: false, needsAgent: true },
  cancel_shutdown: { label: 'Cancelar desligamento', destructive: false, needsAgent: true },
  // Ligar: o computador está desligado; quem envia o pacote é outro agente da mesma rede.
  wake: { label: 'Ligar', destructive: false, needsAgent: false },
});

// Ciclo de vida. Um comando nunca é tratado como executado só por ter sido enviado.
//   pending  → criado no servidor
//   sent     → entregue ao agente (WebSocket)
//   received → agente confirmou o recebimento e validou
//   executed → agente iniciou a ação no sistema operacional
//   confirmed→ estado do computador confirmou o efeito (ficou offline, voltou, acordou…)
//   failed / rejected / expired → fim sem sucesso
export const COMMAND_STATUS = Object.freeze([
  'pending', 'sent', 'received', 'executed', 'confirmed', 'failed', 'rejected', 'expired',
]);
export const FINAL_STATUS = new Set(['confirmed', 'failed', 'rejected', 'expired']);

// Estado do computador mostrado no painel.
export const DEVICE_STATES = Object.freeze([
  'online', 'offline', 'sleeping', 'starting', 'shutting_down', 'restarting', 'unknown',
]);

export const SHUTDOWN_DELAY = Object.freeze({ min: 0, max: 600, default: 30 });

const MAC_PATTERN = /^([0-9A-F]{2})([:-]?)([0-9A-F]{2})\2([0-9A-F]{2})\2([0-9A-F]{2})\2([0-9A-F]{2})\2([0-9A-F]{2})$/i;

// "aa-bb-cc-dd-ee-ff", "AA:BB:…" ou "aabbccddeeff" → "AA:BB:CC:DD:EE:FF". Inválido → null.
export function normalizeMac(value) {
  if (typeof value !== 'string') return null;
  const m = MAC_PATTERN.exec(value.trim());
  if (!m) return null;
  const parts = [m[1], m[3], m[4], m[5], m[6], m[7]].map((p) => p.toUpperCase());
  if (parts.every((p) => p === '00') || parts.every((p) => p === 'FF')) return null;
  return parts.join(':');
}

const ipv4 = (value) => {
  if (typeof value !== 'string') return null;
  const parts = value.trim().split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null;
};

// Destino do pacote mágico: só broadcast global ou redes privadas (RFC 1918). Impede que o agente
// seja usado para enviar UDP a endereços da internet.
export function normalizeBroadcast(value) {
  if (value === undefined || value === null || value === '') return '255.255.255.255';
  const n = ipv4(value);
  if (!n) return null;
  const [a, b] = n;
  const isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  if (n.join('.') === '255.255.255.255' || isPrivate) return n.join('.');
  return null;
}

// Pacote mágico: 6 bytes 0xFF + MAC repetido 16 vezes (102 bytes).
export function magicPacket(mac) {
  const normalized = normalizeMac(mac);
  if (!normalized) throw new Error('invalid_mac');
  const bytes = normalized.split(':').map((h) => Number.parseInt(h, 16));
  const out = new Uint8Array(6 + 16 * 6).fill(0xff, 0, 6);
  for (let i = 0; i < 16; i++) out.set(bytes, 6 + i * 6);
  return out;
}

export function clampDelay(value) {
  const n = Number.isInteger(value) ? value : SHUTDOWN_DELAY.default;
  return Math.min(SHUTDOWN_DELAY.max, Math.max(SHUTDOWN_DELAY.min, n));
}
