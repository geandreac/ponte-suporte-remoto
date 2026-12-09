// Migrações versionadas do banco. Cada uma tem `up` e `down` (reversível).
// Nunca altere uma migração já publicada: crie a próxima.
//
// Modelo (v1):
// - users ............ contas (senha só como hash scrypt versionado)
// - web_sessions ..... navegadores conectados à conta ("dispositivos confiáveis"), token só como hash
// - devices .......... computadores vinculados (agente); configuração de rede embutida (1:1, sem tabela à parte)
// - pairing_codes .... códigos temporários de vínculo (só hash)
// - commands ......... comandos de energia e seu ciclo de vida (resultado embutido: 1:1)
// - events ........... histórico/auditoria por conta (retenção limitada, ver eventRetentionDays)
// - server_secrets ... segredos do servidor (chave de pseudonimização de rede)
//
// v2:
// - automations ...... ações de energia agendadas (horário local + dias da semana + fuso)

export const MIGRATIONS = [
  {
    version: 1,
    up: `
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE COLLATE NOCASE,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE web_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        label TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX web_sessions_user ON web_sessions(user_id);

      CREATE TABLE devices (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        public_key TEXT NOT NULL UNIQUE,
        os TEXT NOT NULL DEFAULT '',
        agent_version TEXT NOT NULL DEFAULT '',
        capabilities TEXT NOT NULL DEFAULT '{}',
        mac_address TEXT,
        broadcast_address TEXT,
        wol_enabled INTEGER NOT NULL DEFAULT 0,
        network_hint TEXT,
        last_state TEXT NOT NULL DEFAULT 'unknown',
        paired_at INTEGER NOT NULL,
        last_seen_at INTEGER
      );
      CREATE INDEX devices_user ON devices(user_id);

      CREATE TABLE pairing_codes (
        code_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE INDEX pairing_codes_user ON pairing_codes(user_id);

      CREATE TABLE commands (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        relay_device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'user',
        error TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        sent_at INTEGER,
        received_at INTEGER,
        executed_at INTEGER,
        finished_at INTEGER,
        UNIQUE (user_id, idempotency_key)
      );
      CREATE INDEX commands_device ON commands(device_id, created_at DESC);

      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT,
        type TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX events_user_time ON events(user_id, created_at DESC);

      -- Segredos do próprio servidor (ex.: chave para pseudonimizar o endereço de rede).
      CREATE TABLE server_secrets (
        name TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
    down: `
      DROP TABLE server_secrets;
      DROP TABLE events;
      DROP TABLE commands;
      DROP TABLE pairing_codes;
      DROP TABLE devices;
      DROP TABLE web_sessions;
      DROP TABLE users;
    `,
  },
  {
    version: 2,
    up: `
      CREATE TABLE automations (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        name TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL,
        time TEXT NOT NULL,            -- 'HH:MM' no fuso abaixo
        days INTEGER NOT NULL,         -- bits: 0 = domingo … 6 = sábado
        timezone TEXT NOT NULL,        -- IANA, ex.: America/Sao_Paulo
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_command_id TEXT,
        last_result TEXT,              -- 'sent' | 'rejected:<erro>' | 'missed'
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX automations_user ON automations(user_id);
      CREATE INDEX automations_due ON automations(enabled, next_run_at);
    `,
    down: `
      DROP TABLE automations;
    `,
  },
];
