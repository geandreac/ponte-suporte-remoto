// Chaves de acesso remoto pelo celular (Painel Ponte → computador com acesso sem supervisão).
//
// - O celular gera um par ECDSA P-256 (WebCrypto, chave privada não exportável).
// - Autorização (uma vez, com a pessoa no computador): o computador mostra um código aleatório
//   na própria tela; a pessoa digita no celular, que envia a chave pública com
//   HMAC(código, chave pública | ID do computador | nome). O servidor repassa, mas não conhece o
//   código, então não consegue trocar a chave por outra.
// - Acesso: o celular assina o desafio do computador amarrado às impressões digitais DTLS
//   (mesmo esquema da senha, com assinatura no lugar do HMAC).
//
// Usa só WebCrypto (`globalThis.crypto.subtle`): funciona no navegador e no Node.

export const KEY_PROOF_PREFIX = 'ponte-unattended-key-v1';
export const KEY_AUTH_PREFIX = 'ponte-remote-key-auth-v1';
// Alfabeto sem caracteres ambíguos (o mesmo dos convites). 10 símbolos = 50 bits.
export const AUTH_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const AUTH_CODE_LENGTH = 10;
export const AUTH_CODE_PATTERN = /^[2-9A-HJKMNP-Z]{10}$/;
export const SPKI_PATTERN = /^[A-Za-z0-9+/]{120,180}={0,2}$/;
export const SIGNATURE_PATTERN = /^[A-Za-z0-9+/]{86}==$/; // 64 bytes (r|s) em base64
export const MAC_PATTERN = /^[A-Za-z0-9+/]{43}=$/; // HMAC-SHA256 em base64

const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', hash: 'SHA-256' };
const enc = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;

export function toBase64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s);
}

export function fromBase64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const base64url = (bytes) => toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

// "abcde-fghjk" / "ABCDE FGHJK" → "ABCDEFGHJK"
export function normalizeAuthCode(text) {
  return String(text ?? '').toUpperCase().replace(/[\s-]/g, '');
}

export function formatAuthCode(code) {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

export function randomAuthCode() {
  const out = [];
  const buf = new Uint8Array(1);
  while (out.length < AUTH_CODE_LENGTH) {
    globalThis.crypto.getRandomValues(buf);
    // Rejeição para não enviesar (31 símbolos; 248 = 8 × 31).
    if (buf[0] < 248) out.push(AUTH_CODE_ALPHABET[buf[0] % AUTH_CODE_ALPHABET.length]);
  }
  return out.join('');
}

// Identificador estável do celular, derivado da chave pública (não precisa ser secreto).
export async function techIdFor(spkiBase64) {
  const digest = await subtle().digest('SHA-256', fromBase64(spkiBase64));
  return `k${base64url(digest).slice(0, 32)}`;
}

export function keyProofPayload({ deviceId, nonce, techId, binding }) {
  return `${KEY_PROOF_PREFIX}|${deviceId}|${nonce}|${techId}|${binding}`;
}

export function keyAuthPayload({ deviceId, publicKey, name }) {
  return `${KEY_AUTH_PREFIX}|${deviceId}|${publicKey}|${name}`;
}

// Importa e valida uma chave pública P-256 (SPKI em base64). Devolve null se inválida.
export async function importPublicKey(spkiBase64) {
  if (typeof spkiBase64 !== 'string' || !SPKI_PATTERN.test(spkiBase64)) return null;
  try {
    return await subtle().importKey('spki', fromBase64(spkiBase64), ECDSA, true, ['verify']);
  } catch {
    return null;
  }
}

export async function generateKeyPair() {
  // Chave privada não exportável: nem o próprio site consegue copiá-la.
  const pair = await subtle().generateKey(ECDSA, false, ['sign', 'verify']);
  const spki = toBase64(await subtle().exportKey('spki', pair.publicKey));
  return { privateKey: pair.privateKey, publicKey: spki, techId: await techIdFor(spki) };
}

export async function signProof(privateKey, fields) {
  const sig = await subtle().sign(SIGN, privateKey, enc.encode(keyProofPayload(fields)));
  return toBase64(sig);
}

export async function verifyProof(spkiBase64, signature, fields) {
  if (typeof signature !== 'string' || !SIGNATURE_PATTERN.test(signature)) return false;
  const key = await importPublicKey(spkiBase64);
  if (!key) return false;
  try {
    return await subtle().verify(SIGN, key, fromBase64(signature), enc.encode(keyProofPayload(fields)));
  } catch {
    return false;
  }
}

async function hmacKey(code) {
  return subtle().importKey('raw', enc.encode(normalizeAuthCode(code)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function authMac(code, fields) {
  const mac = await subtle().sign('HMAC', await hmacKey(code), enc.encode(keyAuthPayload(fields)));
  return toBase64(mac);
}

// Comparação em tempo constante feita pelo próprio WebCrypto.
export async function verifyAuthMac(code, mac, fields) {
  if (typeof mac !== 'string' || !MAC_PATTERN.test(mac)) return false;
  return subtle().verify('HMAC', await hmacKey(code), fromBase64(mac), enc.encode(keyAuthPayload(fields)));
}
