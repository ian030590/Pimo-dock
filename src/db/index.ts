import { createHash } from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';
import { migrations } from './migrations.ts';

export { constants } from 'node:sqlite';
export type { DatabaseSync } from 'node:sqlite';

export function openDb(path: string, readOnly = false) {
  const db = new DatabaseSync(path, {
    readOnly, enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false, allowExtension: false
  });
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;');
    if (!readOnly) db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function transaction<T>(db: Pick<DatabaseSync, 'exec'>, run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function claimServer(path: string) {
  const lock = openDb(path);
  try {
    // SQLite releases this separate database's write lock when the service process dies.
    lock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
    return lock;
  } catch {
    lock.close();
    throw new Error('資料目錄已由另一個服務程序使用。請先停止原有服務，再啟動這個程序。');
  }
}

export function sha256(data: string | Uint8Array) {
  return createHash('sha256').update(data).digest('hex');
}

type Migration = { id: number; checksum: string };

export function migrate(db: DatabaseSync, verifyOnly = false) {
  if (!verifyOnly) db.exec('CREATE TABLE IF NOT EXISTS core_migrations (id INTEGER PRIMARY KEY, checksum TEXT NOT NULL) STRICT');
  const applied = db.prepare('SELECT id, checksum FROM core_migrations ORDER BY id').all() as Migration[];
  const version = db.prepare('PRAGMA user_version').get()?.user_version;
  const expectedVersion = applied.length < 2 ? 0 : applied.at(-1)?.id;
  if ((verifyOnly && applied.length === 0) || version !== expectedVersion ||
      applied.some((row, index) => row.id !== migrations[index]?.id || row.checksum !== sha256(migrations[index].sql))) {
    throw new Error('資料庫版本驗證失敗。請使用建立這份資料的程式版本，或從已驗證的備份還原。');
  }
  if (verifyOnly) return false;
  for (const migration of migrations.slice(applied.length)) {
    db.exec(migration.sql);
    db.prepare('INSERT INTO core_migrations VALUES (?, ?)').run(migration.id, sha256(migration.sql));
  }
  return applied.length !== migrations.length;
}

export function checkIntegrity(db: DatabaseSync) {
  const rows = db.prepare('PRAGMA integrity_check').all();
  if (rows.length !== 1 || rows[0].integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
    throw new Error('資料庫完整性檢查失敗。請保留原始檔案，改用另一份已驗證的備份。');
  }
}

export async function snapshot(db: DatabaseSync, destination: string) {
  await backup(db, destination);
}
