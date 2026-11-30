import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from '../db/index.ts';
import { derive, seal, unseal } from './crypto.ts';

export const legacyName = 'pmeverything';
export const legacyDatabaseFile = legacyName + '.sqlite';

export function adoptDatabase(dir: string, file: string) {
  const old = join(dir, legacyDatabaseFile);
  const path = join(dir, file);
  if (existsSync(old)) {
    if (existsSync(path)) throw new Error('同時找到新舊資料庫，請確認資料來源。');
    // Publish the main file last so an interrupted move can resume before SQLite opens it.
    for (const suffix of ['-wal', '-shm', '']) {
      if (!existsSync(old + suffix)) continue;
      if (existsSync(path + suffix)) throw new Error('新舊資料庫附屬檔案衝突。');
      renameSync(old + suffix, path + suffix);
    }
  }
}

export function rekeyValues(db: DatabaseSync, master: Buffer) {
  function convert(purpose: string) {
    const old = derive(master, purpose, legacyName);
    const key = derive(master, purpose);
    return (aad: string, value: string) => seal(key, aad, unseal(old, aad, value));
  }
  const vault = convert('vault'), actions = convert('actions'), devices = convert('push-devices');
  for (const { id, version, sealed } of db.prepare('SELECT id,version,sealed FROM vault').iterate()) {
    db.prepare('UPDATE vault SET sealed=? WHERE id=?').run(vault(JSON.stringify([id,version]), String(sealed)), id);
  }
  for (const { id, payload, result, undo_data } of db.prepare('SELECT id,payload,result,undo_data FROM actions').iterate()) {
    db.prepare('UPDATE actions SET payload=?,result=?,undo_data=? WHERE id=?').run(actions(String(id), String(payload)),
      result === null ? null : actions(id + ':result', String(result)),
      undo_data === null ? null : actions(id + ':undo', String(undo_data)), id);
  }
  for (const { id, endpoint_hash, sealed } of db.prepare('SELECT id,endpoint_hash,sealed FROM push_devices').iterate()) {
    db.prepare('UPDATE push_devices SET sealed=? WHERE id=?').run(devices(String(endpoint_hash), String(sealed)), id);
  }
}
