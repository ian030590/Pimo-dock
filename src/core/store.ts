import { adoptDatabase, legacyName, rekeyValues } from './legacy.ts';
import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import { migrate, openDb, transaction } from '../db/index.ts';
import type { DatabaseSync } from '../db/index.ts';
import { createHmac } from 'node:crypto';
import { derive, equal, readKey, seal } from './crypto.ts';
import { Audit } from './audit.ts';
import { Vault } from './vault.ts';

export const databaseFile = 'pimo.sqlite';

export function verifyKey(db: DatabaseSync, key: Buffer) {
  const proof = db.prepare("SELECT value FROM settings WHERE key = 'key_proof'").get()?.value;
  for (const namespace of ['pimo', legacyName]) {
    if (typeof proof === 'string' && equal(proof, keyProof(key, namespace))) return namespace;
  }
  throw new Error('主金鑰與資料庫不相符。請找回建立這份資料時使用的主金鑰，再重新啟動或還原。');
}

function keyProof(key: Buffer, namespace = 'pimo') {
  return createHmac('sha256', derive(key, 'key-proof', namespace)).update(namespace).digest('hex');
}

export function openStore(config: Config) {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  adoptDatabase(config.dataDir, databaseFile);
  const path = join(config.dataDir, databaseFile);
  const key = readKey(config.keyFile, !existsSync(path));
  const db = openDb(path);
  const audit = new Audit(db, key);
  try {
    const upgraded = transaction(db, () => {
      const hadSchema = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'settings'").get());
      const namespace = hadSchema ? verifyKey(db, key) : 'pimo';
      let resultKey = derive(key, 'actions', namespace);
      db.function('pm_seal_action_result', { directOnly: true }, (id, result) =>
        seal(resultKey, String(id) + ':result', String(result)));
      const applied = migrate(db);
      if (namespace === legacyName) {
        new Audit(db, key, namespace).verify();
        rekeyValues(db, key);
        resultKey = derive(key, 'actions');
        audit.resign();
        const pending = db.prepare("SELECT action_id FROM deployments WHERE state IN ('received','approved','activating')").all();
        for (const { action_id } of pending) {
          if (action_id === null) continue;
          db.prepare("UPDATE actions SET state='cancelled', due=NULL WHERE id=?").run(action_id);
          audit.append({ actor: 'system:delivery', action: 'system.deploy.activate', risk: 'high', transition: 'cancelled',
            payload_hash: null, summary: '更名已取消舊版上線憑證，請重新交付版本。' });
        }
        db.exec("UPDATE deployments SET state='failed',reason='更名後需重新交付版本' WHERE state IN ('received','approved','activating')");
        db.prepare("UPDATE settings SET value=? WHERE key='key_proof'").run(keyProof(key));
      }
      if (!hadSchema) {
        db.prepare("INSERT INTO settings VALUES ('key_proof', ?)").run(keyProof(key));
        audit.initialize();
      }
      audit.verify();
      return hadSchema && (applied || namespace === legacyName);
    });
    if (upgraded) db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    return { db, path, key, audit, vault: new Vault(db, key) };
  } catch (error) {
    db.close();
    throw error;
  }
}

export type Store = ReturnType<typeof openStore>;
