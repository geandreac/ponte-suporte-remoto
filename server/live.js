// Atualizações em tempo real do painel (WebSocket /live): estado dos computadores, comandos e
// histórico chegam por evento, sem o navegador ficar consultando o servidor (sem polling).
// Autenticado pelo mesmo cookie da API; só recebe eventos da própria conta.

import { WebSocket, WebSocketServer } from 'ws';
import { isOriginAllowed } from './signaling.js';

const HEARTBEAT_MS = 25_000;

export function createLive({ platform, api, config }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const byUser = new Map(); // userId -> Set<{ ws, sessionId }>

  const send = (ws, type, data) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, data }));
  };

  const unsubscribe = platform.onPublish((userId, type, data) => {
    const clients = byUser.get(userId);
    if (!clients) return;
    for (const c of clients) {
      if (type === 'session-revoked' && data.sessionId === c.sessionId) {
        send(c.ws, 'signed-out', {});
        c.ws.close(4401, 'revoked');
        continue;
      }
      if (type !== 'session-revoked') send(c.ws, type, data);
    }
  });

  function upgrade(req, socket, head) {
    const reject = (status) => {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (!isOriginAllowed(req, config.allowedOrigins)) return reject('403 Forbidden');
    const session = api.sessionFor(req);
    if (!session) return reject('401 Unauthorized');
    wss.handleUpgrade(req, socket, head, (ws) => {
      const client = { ws, sessionId: session.sessionId, alive: true };
      const userId = session.user.id;
      if (!byUser.has(userId)) byUser.set(userId, new Set());
      byUser.get(userId).add(client);
      ws.on('pong', () => { client.alive = true; });
      ws.on('message', () => {}); // canal só de descida
      ws.on('close', () => {
        const set = byUser.get(userId);
        set?.delete(client);
        if (set?.size === 0) byUser.delete(userId);
      });
      send(ws, 'snapshot', {
        user: session.user, devices: platform.listDevices(userId), summary: platform.summary(userId),
      });
    });
  }

  const heartbeat = setInterval(() => {
    for (const set of byUser.values()) {
      for (const c of set) {
        if (!c.alive) {
          c.ws.terminate();
          continue;
        }
        c.alive = false;
        c.ws.ping();
      }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  return {
    upgrade,
    close() {
      clearInterval(heartbeat);
      unsubscribe();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}
