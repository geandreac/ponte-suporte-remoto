// Hash de senhas de conta: scrypt com salt aleatório e parâmetros versionados no próprio valor.
// Formato: scrypt$1$<N>$<r>$<p>$<salt base64>$<hash base64>

import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);
export const ACCOUNT_KDF = Object.freeze({ N: 2 ** 15, r: 8, p: 1 });
const KEY_LEN = 32;
const maxmem = ({ N, r, p }) => 256 * N * r * p + 16 * 1024 * 1024;

export async function hashPassword(password, kdf = ACCOUNT_KDF) {
  const salt = randomBytes(16);
  const key = await scrypt(String(password).normalize('NFKC'), salt, KEY_LEN, { ...kdf, maxmem: maxmem(kdf) });
  return ['scrypt', 1, kdf.N, kdf.r, kdf.p, salt.toString('base64'), key.toString('base64')].join('$');
}

export async function verifyPassword(password, stored) {
  const parts = typeof stored === 'string' ? stored.split('$') : [];
  if (parts.length !== 7 || parts[0] !== 'scrypt' || parts[1] !== '1') return false;
  const [N, r, p] = parts.slice(2, 5).map(Number);
  const expected = Buffer.from(parts[6], 'base64');
  try {
    const key = await scrypt(String(password).normalize('NFKC'), Buffer.from(parts[5], 'base64'), expected.length, {
      N, r, p, maxmem: maxmem({ N, r, p }),
    });
    return timingSafeEqual(key, expected);
  } catch {
    return false;
  }
}

// Hash fixo usado quando a conta não existe: o tempo de resposta não revela quais e-mails existem.
let dummy = null;
export async function dummyHash() {
  dummy ??= await hashPassword(randomBytes(16).toString('hex'));
  return dummy;
}
