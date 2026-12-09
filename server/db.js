// Banco de dados da plataforma (contas, computadores, comandos, histórico).
//
// Usa o SQLite embutido no Node (`node:sqlite`), sem dependências novas. Toda a aplicação fala
// com o banco por meio dos repositórios (server/repositories.js): trocar por outro banco depois
// é uma mudança localizada. Migrações versionadas e reversíveis em server/migrations.js.

import { MIGRATIONS } from './migrations.js';

let DatabaseSync;

async function loadDriver() {
  if (DatabaseSync) return DatabaseSync;
  // O Node 22 avisa que o módulo é experimental; o aviso não traz informação útil em produção.
  const original = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    const text = typeof warning === 'string' ? warning : warning?.message;
    if (/SQLite is an experimental feature/.test(text ?? '')) return;
    original.call(process, warning, ...rest);
  };
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } finally {
    process.emitWarning = original;
  }
  return DatabaseSync;
}

export async function openDatabase(file = ':memory:', { migrate: shouldMigrate = true } = {}) {
  const Driver = await loadDriver();
  const db = new Driver(file);
  db.exec('PRAGMA foreign_keys = ON;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  if (shouldMigrate) migrate(db);
  return db;
}

export function currentVersion(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
  return db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get().v;
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// Aplica (ou desfaz) migrações até `target`. Cada passo roda numa transação própria.
export function migrate(db, target = MIGRATIONS.at(-1).version) {
  let version = currentVersion(db);
  while (version < target) {
    const next = MIGRATIONS.find((m) => m.version === version + 1);
    if (!next) throw new Error(`Migração ${version + 1} não encontrada`);
    transaction(db, () => {
      db.exec(next.up);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(next.version, Date.now());
    });
    version = next.version;
  }
  while (version > target) {
    const current = MIGRATIONS.find((m) => m.version === version);
    transaction(db, () => {
      db.exec(current.down);
      db.prepare('DELETE FROM schema_migrations WHERE version = ?').run(current.version);
    });
    version -= 1;
  }
  return version;
}
