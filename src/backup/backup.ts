import { legacyDatabaseFile } from '../core/legacy.ts';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, constants, copyFileSync, createReadStream, existsSync, linkSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { containsPath, resolvedPath } from '../config.ts';
import type { Config } from '../config.ts';
import { checkIntegrity, migrate, openDb, snapshot } from '../db/index.ts';
import { Audit } from '../core/audit.ts';
import { readKey } from '../core/crypto.ts';
import { databaseFile, verifyKey } from '../core/store.ts';
import type { Store } from '../core/store.ts';

const manifestFile = 'manifest.json';
const tag = 'pimo';
const localBackupName = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const execute = promisify(execFile);
const manifest = z.strictObject({
  version: z.literal(1), file: z.enum([databaseFile, legacyDatabaseFile]), sha256: z.string().regex(/^[a-f0-9]{64}$/), created: z.iso.datetime()
});

async function checksum(path: string) {
  const digester = createHash('sha256');
  for await (const chunk of createReadStream(path)) digester.update(chunk as Buffer);
  return digester.digest('hex');
}

async function restic(config: NonNullable<Config['restic']>, args: string[], cwd?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, RESTIC_REPOSITORY: config.repository, RESTIC_PASSWORD_FILE: config.passwordFile };
  delete env.PM_MASTER_KEY_FILE;
  delete env.RESTIC_PASSWORD;
  delete env.RESTIC_PASSWORD_COMMAND;
  try {
    await execute('restic', args, { env, cwd, windowsHide: true, timeout: 60 * 60_000, maxBuffer: 1024 * 1024 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('找不到 restic。請在伺服器安裝 restic 後，再執行加密備份或還原。');
    }
    const stderr = (error as { stderr?: string }).stderr?.trimEnd();
    if (stderr) console.error(stderr.split(/\r?\n/).slice(-10).join('\n'));
    throw new Error('加密備份程式執行失敗。請檢查備份位置、權限、密碼檔與網路後重試。');
  }
}

function inspect(path: string, key: Buffer) {
  const db = openDb(path, true);
  try {
    checkIntegrity(db);
    migrate(db, true);
    return new Audit(db, key, verifyKey(db, key)).verify();
  } finally {
    db.close();
  }
}

async function verifySnapshot(folder: string, key: Buffer) {
  const record = manifest.safeParse(JSON.parse(readFileSync(join(folder, manifestFile), 'utf8')));
  if (!record.success || record.data.sha256 !== await checksum(join(folder, record.data.file))) {
    throw new Error('備份驗證清單與資料庫不符。請保留原備份，改用另一份已驗證的備份。');
  }
  return { created: record.data.created, auditEvents: inspect(join(folder, record.data.file), key) };
}

function localBackups(root: string) {
  if (!existsSync(root)) return [];
  if (realpathSync(root) !== root) throw new Error('備份目錄的位置不符。請將資料目錄內的 backups 設為一般目錄。');
  return readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && localBackupName.test(entry.name))
    .map(entry => entry.name).sort().reverse().map(name => join(root, name));
}

async function pruneLocal(root: string, key: Buffer) {
  let verified = 0;
  for (const path of localBackups(root)) {
    if (!containsPath(root, path) || !existsSync(path) || realpathSync(path) !== path) continue;
    if (verified >= 14) {
      rmSync(path, { recursive: true, force: true });
    } else {
      try {
        await verifySnapshot(path, key);
        verified++;
      } catch {
        // An unreadable backup does not count toward the copies needed before pruning.
      }
    }
  }
}

export async function createBackup(config: Config, store: Store) {
  const created = new Date().toISOString();
  const root = join(config.dataDir, 'backups');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (realpathSync(root) !== root) throw new Error('備份目錄的位置不符。請將資料目錄內的 backups 設為一般目錄。');
  const folder = mkdtempSync(join(root, '.snapshot-'));
  try {
    await writeSnapshot(store, folder, created);
    if (config.restic) {
      await restic(config.restic, ['backup', '--tag', tag, databaseFile, manifestFile], folder);
      await restic(config.restic, ['forget', '--tag', tag, '--group-by', 'host,tags', '--keep-daily', '14',
        '--keep-weekly', '8', '--keep-monthly', '12', '--prune']);
    } else {
      const destination = join(root, created.replaceAll(':', '-') + '-' + randomUUID());
      renameSync(folder, destination);
      await pruneLocal(root, store.key);
      return destination;
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  return 'restic';
}

export async function writeSnapshot(store: Store, folder: string, created = new Date().toISOString()) {
  const path = join(folder, databaseFile);
  writeFileSync(path, '', { mode: 0o600, flag: 'wx' });
  await snapshot(store.db, path);
  const record = { version: 1, file: databaseFile, sha256: await checksum(path), created };
  writeFileSync(join(folder, manifestFile), JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx' });
  await verifySnapshot(folder, store.key);
}

function latestLocal(config: Config) {
  const root = join(config.dataDir, 'backups');
  const [latest] = localBackups(root);
  if (!latest) throw new Error('找不到可驗證的備份。請先建立備份，或指定備份目錄。');
  return latest;
}

async function stage(config: Config, folder: string, from?: string) {
  if (!from && config.restic) {
    await restic(config.restic, ['restore', 'latest', '--tag', tag, '--target', folder]);
    const manifests = readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name === manifestFile)
      .map(entry => join(entry.parentPath, entry.name));
    if (manifests.length !== 1) throw new Error('備份內找不到唯一的驗證清單。請改用另一份備份。');
    return dirname(manifests[0]);
  }
  const source = from ?? latestLocal(config);
  const { file } = manifest.parse(JSON.parse(readFileSync(join(source, manifestFile), 'utf8')));
  for (const name of [file, manifestFile]) copyFileSync(join(source, name), join(folder, name), constants.COPYFILE_EXCL);
  return folder;
}

export async function verifyBackup(config: Config, from?: string, to?: string) {
  const target = to ? resolvedPath(to) : undefined;
  const ensureEmpty = () => {
    if (target && existsSync(target) && readdirSync(target).length) {
      throw new Error('還原目錄內已有檔案。請指定新的目錄或空目錄，原有資料會保留。');
    }
  };
  if (target && containsPath(target, config.keyFile)) throw new Error('還原目錄不可包含主金鑰。請指定其他空目錄。');
  ensureEmpty();
  const temp = mkdtempSync(join(tmpdir(), 'pimo-restore-'));
  try {
    const staged = await stage(config, temp, from);
    const { file } = manifest.parse(JSON.parse(readFileSync(join(staged, manifestFile), 'utf8')));
    const path = join(staged, file);
    const result = await verifySnapshot(staged, readKey(config.keyFile, false));
    if (target) {
      ensureEmpty();
      mkdirSync(target, { recursive: true, mode: 0o700 });
      const stagedFile = join(target, '.' + randomUUID() + '.restore');
      try {
        copyFileSync(path, stagedFile, constants.COPYFILE_EXCL);
        chmodSync(stagedFile, 0o600);
        const destination = join(target, databaseFile);
        // A hard link publishes the complete file without overwriting existing data.
        linkSync(stagedFile, destination);
      } finally {
        rmSync(stagedFile, { force: true });
      }
    }
    return result;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
