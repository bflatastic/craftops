import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

/** Opens the single service database. `:memory:` is used by tests. */
export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (namespace TEXT NOT NULL, version INTEGER NOT NULL, applied_at TEXT NOT NULL, PRIMARY KEY (namespace, version))');
  return db;
}

/**
 * Applies `migrations[i]` as version i+1 of `namespace`, each in its own transaction.
 * Migrations are append-only: never edit one that has shipped.
 */
export function migrate(db: Db, namespace: string, migrations: readonly string[]): void {
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations WHERE namespace = ?').get(namespace) as { v: number };
  for (let version = row.v + 1; version <= migrations.length; version++) {
    // rebuilding a table (the only way SQLite drops a constraint) needs foreign keys off, and that pragma only works outside a transaction
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      tx(db, () => {
        db.exec(migrations[version - 1]!);
        if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error(`Migration ${version} of "${namespace}" would leave rows pointing at missing rows`);
        db.prepare('INSERT INTO schema_migrations (namespace, version, applied_at) VALUES (?, ?, ?)').run(namespace, version, new Date().toISOString());
      });
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }
}

/** Runs `fn` in an IMMEDIATE transaction (takes the write lock up front so claims cannot interleave). Not re-entrant. */
export function tx<T>(db: Db, fn: () => T): T {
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
