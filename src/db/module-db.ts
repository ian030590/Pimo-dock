import { constants as sql, openDb, sha256, transaction } from './index.ts';
import type { DatabaseSync } from './index.ts';

const functions = new Set([
  'abs', 'avg', 'coalesce', 'count', 'date', 'datetime', 'glob', 'group_concat', 'hex', 'ifnull', 'instr',
  'json', 'json_array', 'json_extract', 'json_group_array', 'json_object', 'json_valid', 'length', 'like',
  'lower', 'ltrim', 'max', 'min', 'nullif', 'printf', 'replace', 'round', 'rtrim', 'strftime', 'substr',
  'sum', 'time', 'total', 'trim', 'typeof', 'unixepoch', 'upper'
]);
const alterFunctions = new Set([
  'sqlite_rename_table', 'sqlite_rename_test', 'sqlite_rename_quotefix', 'sqlite_rename_column', 'sqlite_drop_column'
]);
const dataWrites = [sql.SQLITE_INSERT, sql.SQLITE_UPDATE, sql.SQLITE_DELETE];
const schemaOperations = [...dataWrites, sql.SQLITE_READ];

export type ModuleDb = Pick<DatabaseSync, 'prepare' | 'exec'>;
export type ModuleMigration = { name: string; source: string };

function guard(db: DatabaseSync, prefix: string, mode: 'read' | 'write' | 'migrate') {
  db.setAuthorizer((code, first, second, database) => {
    const own = first?.toLowerCase().startsWith(prefix);
    const ownTarget = second?.toLowerCase().startsWith(prefix);
    const main = database === 'main';
    const migration = mode === 'migrate';
    // SQLite omits the database name for table reads that reference no column.
    const tableOnlyRead = database === null && second === '';
    const allow = code === sql.SQLITE_SELECT || code === sql.SQLITE_RECURSIVE ||
      (code === sql.SQLITE_FUNCTION && second !== null && functions.has(second.toLowerCase())) ||
      (own && code === sql.SQLITE_READ && (main || tableOnlyRead)) ||
      (mode !== 'read' && main && own && dataWrites.includes(code)) ||
      (mode === 'write' && [sql.SQLITE_TRANSACTION, sql.SQLITE_SAVEPOINT].includes(code)) ||
      (migration && code === sql.SQLITE_FUNCTION && second !== null && alterFunctions.has(second)) ||
      (migration && code === sql.SQLITE_ALTER_TABLE && first === 'main' && ownTarget) ||
      (migration && (
        (main && first === 'sqlite_master' && schemaOperations.includes(code)) ||
        (database === 'temp' && first === 'sqlite_temp_master' && [sql.SQLITE_READ, sql.SQLITE_UPDATE].includes(code))
      )) ||
      (migration && main && (
        (code === sql.SQLITE_CREATE_TABLE && own) ||
        (code === sql.SQLITE_CREATE_INDEX && ownTarget &&
          (own || first?.toLowerCase().startsWith('sqlite_autoindex_' + prefix))) ||
        (code === sql.SQLITE_DROP_INDEX && own && ownTarget) ||
        (code === sql.SQLITE_DROP_TABLE && own) ||
        (code === sql.SQLITE_REINDEX && own) ||
        (code === sql.SQLITE_READ && first === 'pragma_quick_check') ||
        (code === sql.SQLITE_PRAGMA && first === 'quick_check' && ownTarget)
      ));
    return allow ? sql.SQLITE_OK : sql.SQLITE_DENY;
  });
}

export function modulePrefix(id: string) {
  return 'm_' + id + '_';
}

function outsideSchema(db: DatabaseSync, prefix: string) {
  const rows = db.prepare('SELECT type, name, tbl_name, rootpage, sql FROM sqlite_schema ORDER BY type, name').all();
  return JSON.stringify(rows.filter(row => {
    const name = String(row.name).toLowerCase();
    const table = String(row.tbl_name).toLowerCase();
    if (!table.startsWith(prefix)) return true;
    if (row.type === 'table') return !name.startsWith(prefix);
    if (row.type === 'index') {
      return !name.startsWith(prefix) && !(row.sql === null && name.startsWith('sqlite_autoindex_' + table + '_'));
    }
    return true;
  }));
}

export async function useModuleDb<T>(path: string, id: string, readOnly: boolean, run: (db: ModuleDb) => T | Promise<T>) {
  const db = openDb(path, readOnly);
  guard(db, modulePrefix(id), readOnly ? 'read' : 'write');
  try {
    return await run({ prepare: db.prepare.bind(db), exec: db.exec.bind(db) });
  } finally {
    db.close();
  }
}

export function migrateModule(path: string, id: string, migrations: ModuleMigration[]) {
  const prefix = modulePrefix(id);
  const db = openDb(path);
  try {
    transaction(db, () => {
      const applied = db.prepare('SELECT name, checksum FROM module_migrations WHERE module_id = ? ORDER BY name').all(id);
      if (applied.some((row, index) => row.name !== migrations[index]?.name || row.checksum !== sha256(migrations[index].source))) {
        throw new Error('模組的資料庫版本驗證失敗。');
      }
      for (const migration of migrations.slice(applied.length)) {
        const before = outsideSchema(db, prefix);
        guard(db, prefix, 'migrate');
        try {
          db.exec(migration.source);
        } finally {
          db.setAuthorizer(null);
        }
        if (outsideSchema(db, prefix) !== before) throw new Error('模組遷移變更了權限範圍以外的資料庫物件。');
        const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND substr(lower(name), 1, ?) = ?")
          .all(prefix.length, prefix);
        for (const row of tables) {
          const foreignKeys = db.prepare('SELECT "table" FROM pragma_foreign_key_list(?)').all(String(row.name));
          if (foreignKeys.some(key => !String(key.table).toLowerCase().startsWith(prefix))) {
            throw new Error('模組資料表不可參照其他模組或核心資料表。');
          }
        }
        db.prepare('INSERT INTO module_migrations VALUES (?, ?, ?)').run(id, migration.name, sha256(migration.source));
      }
    });
  } finally {
    db.close();
  }
}
