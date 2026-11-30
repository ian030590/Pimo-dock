import type { DatabaseSync } from '../db/index.ts';
import { transaction } from '../db/index.ts';
import { derive, seal, unseal } from './crypto.ts';

export class Vault {
  private db: DatabaseSync;
  private key: Buffer;

  constructor(db: DatabaseSync, master: Buffer) {
    this.db = db;
    this.key = derive(master, 'vault');
  }

  set(id: string, value: string) {
    transaction(this.db, () => {
      const previous = this.db.prepare('SELECT version FROM vault WHERE id = ?').get(id)?.version;
      const version = Number(previous ?? 0) + 1;
      this.db.prepare('INSERT OR REPLACE INTO vault VALUES (?, ?, ?, ?)')
        .run(id, version, seal(this.key, JSON.stringify([id, version]), value), Date.now());
    });
  }

  get(id: string) {
    const row = this.db.prepare('SELECT version, sealed FROM vault WHERE id = ?').get(id);
    if (!row) return undefined;
    return unseal(this.key, JSON.stringify([id, row.version]), String(row.sealed));
  }

  getOrCreate(id: string, generate: () => string) {
    const value = this.get(id);
    if (value !== undefined) return value;
    const created = generate();
    const inserted = this.db.prepare('INSERT INTO vault VALUES (?,1,?,?) ON CONFLICT(id) DO NOTHING')
      .run(id, seal(this.key, JSON.stringify([id, 1]), created), Date.now());
    return inserted.changes ? created : this.get(id)!;
  }

  list() {
    return this.db.prepare('SELECT id, version, updated FROM vault ORDER BY id').all();
  }

  delete(id: string) {
    return this.db.prepare('DELETE FROM vault WHERE id = ?').run(id).changes !== 0;
  }
}
