// Canal do agente de gerenciamento (computadores vinculados a uma conta), no mesmo WebSocket
// da sinalização (/ws). Cada conexão prova a posse da chave Ed25519 do computador assinando o
// desafio único da conexão; o servidor guarda só a chave pública.

import { createHmac, randomBytes } from 'node:crypto';
import { agentAuthPayload, agentPairPayload } from '../shared/device-identity.js';
import { validateAgentMessage } from '../shared/agent-protocol.js';
import { verifyDeviceSignature } from './device-identity.js';
import { createRateLimiter } from './rate-limiter.js';

// Pseudônimo da rede de origem (endereço público; /64 no IPv6), usado só para achar outro
// computador da mesma rede que possa enviar o Wake-on-LAN. O endereço em si não é guardado.
export function networkHint(ip, key) {
  const raw = String(ip ?? '').replace(/^::ffff:/, '');
  const prefix = raw.includes(':') ? raw.split(':').slice(0, 4).join(':') : raw;
  return createHmac('sha256', key).update(prefix).digest('base64url').slice(0, 22);
}

function hintKey(db) {
  const row = db.prepare("SELECT value FROM server_secrets WHERE name = 'network_hint'").get();
  if (row) return row.value;
  const value = randomBytes(32).toString('base64');
  db.prepare("INSERT INTO server_secrets (name, value) VALUES ('network_hint', ?)").run(value);
  return value;
}

export function createAgentHub({ platform, audit, send, now = Date.now }) {
  const pairLimiter = createRateLimiter({ capacity: 10, refillPerSecond: 1 / 30, now });
  const authLimiter = createRateLimiter({ capacity: 30, refillPerSecond: 0.5, now });
  const key = hintKey(platform.db);

  function attach(conn, msg, userId) {
    conn.agent = {
      deviceId: msg.deviceId,
      userId,
      networkHint: networkHint(conn.ip, key),
      os: msg.os,
      agentVersion: msg.agentVersion,
      capabilities: msg.capabilities,
      send: (type, data) => send(conn, type, data),
      close: (code, reason) => conn.ws.close(code, reason),
    };
    return platform.agentConnected(msg.deviceId, conn.agent);
  }

  const handlers = {
    'agent:pair'(conn, msg) {
      if (!pairLimiter.take(conn.ip)) return send(conn, 'agent:error', { code: 'rate_limited' });
      const signed = verifyDeviceSignature({
        deviceId: msg.deviceId, publicKey: msg.publicKey, signature: msg.signature,
        payload: agentPairPayload(conn.nonce, msg.deviceId, msg.code),
      });
      if (!signed) return send(conn, 'agent:error', { code: 'invalid_device' });
      const result = platform.pairDevice(msg);
      if (!result.ok) {
        audit.log('agent_pair_failed', { deviceId: msg.deviceId, ip: conn.ip, error: result.error });
        return send(conn, 'agent:error', { code: result.error });
      }
      const attached = attach(conn, msg, result.userId);
      platform.recordEvent(result.userId, 'device_paired', { deviceId: msg.deviceId, name: attached.name });
      audit.log('agent_paired', { deviceId: msg.deviceId, userId: result.userId, ip: conn.ip });
      send(conn, 'agent:paired', { deviceId: msg.deviceId, name: attached.name });
    },

    'agent:auth'(conn, msg) {
      if (!authLimiter.take(conn.ip)) return send(conn, 'agent:error', { code: 'rate_limited' });
      const publicKey = platform.publicKeyFor(msg.deviceId);
      if (!publicKey) return send(conn, 'agent:unpaired', {});
      const signed = verifyDeviceSignature({
        deviceId: msg.deviceId, publicKey, signature: msg.signature, payload: agentAuthPayload(conn.nonce, msg.deviceId),
      });
      if (!signed) {
        audit.log('agent_auth_failed', { deviceId: msg.deviceId, ip: conn.ip });
        return send(conn, 'agent:error', { code: 'invalid_device' });
      }
      const attached = attach(conn, msg);
      if (!attached.ok) return send(conn, 'agent:unpaired', {});
      send(conn, 'agent:ready', { deviceId: msg.deviceId, name: attached.name });
    },

    'agent:capabilities'(conn, msg) {
      conn.agent.capabilities = msg.capabilities;
      platform.agentConnected(conn.agent.deviceId, conn.agent);
    },
    'agent:unpair'(conn) {
      platform.agentUnpair(conn.agent.deviceId);
    },
    'agent:telemetry'(conn, msg) {
      platform.agentTelemetry(conn.agent.deviceId, msg.metrics);
    },
    'agent:state'(conn, msg) {
      platform.agentState(conn.agent.deviceId, msg.state);
    },
    'agent:command-update'(conn, msg) {
      platform.agentCommandUpdate(conn.agent.deviceId, msg);
    },
    'agent:remote-auth-update'(conn, msg) {
      platform.agentRemoteAuthUpdate(conn.agent.deviceId, msg);
    },
  };

  return {
    handle(conn, parsed) {
      const result = validateAgentMessage(parsed);
      if (!result.ok) return send(conn, 'agent:error', { code: result.error });
      const { type } = result.value;
      const identifying = type === 'agent:pair' || type === 'agent:auth';
      if (conn.role || conn.deviceId) return send(conn, 'agent:error', { code: 'already_in_session' });
      if (identifying === Boolean(conn.agent)) return send(conn, 'agent:error', { code: identifying ? 'already_authenticated' : 'not_authenticated' });
      handlers[type](conn, result.value);
    },
    disconnected(conn) {
      if (conn.agent) platform.agentDisconnected(conn.agent.deviceId, conn.agent);
    },
  };
}
