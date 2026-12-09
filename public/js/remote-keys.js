// Chaves deste navegador para acessar computadores pelo celular (Painel Ponte).
//
// A chave privada é um CryptoKey NÃO exportável guardado no IndexedDB: o próprio site pode usá-la
// para assinar, mas não consegue lê-la nem copiá-la. Apagar os dados do site apaga a chave (aí é só
// autorizar de novo no computador). Nada disso vai para o servidor.

import { signProof } from '../../shared/remote-key.js';

const DB = 'ponte';
const STORE = 'remote-keys';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'remoteDeviceId' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req?.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

export const remoteKeysSupported = () => typeof indexedDB !== 'undefined' && Boolean(globalThis.crypto?.subtle);

export function getRemoteKey(remoteDeviceId) {
  return tx('readonly', (s) => s.get(String(remoteDeviceId))).then((r) => r ?? null).catch(() => null);
}

export function listRemoteKeys() {
  return tx('readonly', (s) => s.getAll()).catch(() => []);
}

// record: { remoteDeviceId, panelDeviceId, techId, publicKey, privateKey (CryptoKey), name, deviceName, createdAt }
export function saveRemoteKey(record) {
  return tx('readwrite', (s) => s.put(record));
}

export function deleteRemoteKey(remoteDeviceId) {
  return tx('readwrite', (s) => s.delete(String(remoteDeviceId)));
}

// Função de prova para o ViewerController: assina o desafio do computador com a chave guardada.
export function keyAuthFor(record) {
  return async (challenge, binding) => {
    if (challenge.deviceId !== record.remoteDeviceId) throw new Error('outro computador');
    const signature = await signProof(record.privateKey, {
      deviceId: challenge.deviceId, nonce: challenge.nonce, techId: record.techId, binding,
    });
    return { signature, techId: record.techId };
  };
}
