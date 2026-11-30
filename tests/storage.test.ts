import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBackup, verifyBackup } from '../src/backup/backup.ts';
import { loadConfig } from '../src/config.ts';
import { createAgent, owner } from '../src/core/agents.ts';
import { derive, readKey, seal, unseal } from '../src/core/crypto.ts';
import { Gateway } from '../src/core/gateway.ts';
import { databaseFile, openStore } from '../src/core/store.ts';
import { Audit } from '../src/core/audit.ts';
import { openDb, sha256 } from '../src/db/index.ts';
import { migrations } from '../src/db/migrations.ts';
import { workspace } from './fixtures/harness.ts';

test('startup validates config and refuses a changed applied migration', t => {
  const w = workspace(t);
  assert.equal(w.config.host, '127.0.0.1');
  assert.equal(w.config.approvalDelay, 8000);
  for (const env of [
    { PM_PORT: '0' }, { PM_HOST: 'nonsense' }, { PM_ORIGIN: 'http://pm.example.test' },
    { PM_ORIGIN: 'https://pm.example.test', PM_RP_ID: 'mismatch.test' },
    { PM_MASTER_KEY_FILE: join(w.config.dataDir, 'master.key') }, { RESTIC_REPOSITORY: 'somewhere' }
  ]) assert.throws(() => loadConfig({ ...w.env, ...env }), /[\u3400-\u9fff]/u);
  const store = openStore(w.config);
  assert.equal(store.db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
  assert.equal(store.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
  assert.equal(store.db.prepare('PRAGMA busy_timeout').get()?.timeout, 5000);
  store.db.exec("UPDATE core_migrations SET checksum = 'modified'");
  store.db.close();
  assert.throws(() => openStore(w.config), /資料庫版本驗證失敗/);
});

test('a verified original-schema backup upgrades while preserving credentials and sealing eligible legacy results', async t => {
  const w = workspace(t);
  mkdirSync(w.config.dataDir, { recursive: true });
  const key = readKey(w.config.keyFile, true);
  const path = join(w.config.dataDir, databaseFile);
  const db = openDb(path);
  const sentinel = 'legacy-action-data-8472';
  const writeSentinel = 'legacy-action-write-2302';
  try {
    const first = migrations[0];
    db.exec(first.sql);
    db.exec('CREATE TABLE core_migrations (id INTEGER PRIMARY KEY, checksum TEXT NOT NULL) STRICT');
    db.prepare('INSERT INTO core_migrations VALUES (?, ?)').run(first.id, sha256(first.sql));
    const proof = createHmac('sha256', derive(key, 'key-proof')).update('pimo').digest('hex');
    db.prepare("INSERT INTO settings VALUES ('key_proof', ?), ('enrolled', '1')").run(proof);
    new Audit(db, key).initialize();
    db.prepare('INSERT INTO credentials VALUES (?, ?, ?, ?)').run('legacy-id', Buffer.from('fixture'), 6, '[]');
    const result = db.prepare(`INSERT INTO actions(id, actor, name, risk, state, payload, payload_hash, summary, created, result)
      VALUES (?, 'owner', 'demo.old', ?, 'succeeded', '', '', '', 1, ?)`);
    result.run('old', 'read', JSON.stringify(sentinel));
    result.run('old-write', 'reversible', JSON.stringify(writeSentinel));
    result.run('old-large', 'reversible', JSON.stringify('測'.repeat(24_000)));
  } finally { db.close(); }
  assert.ok(readFileSync(path).includes(sentinel));
  const legacyBackup = join(w.root, 'legacy-backup');
  mkdirSync(legacyBackup);
  const snapshot = readFileSync(path);
  writeFileSync(join(legacyBackup, databaseFile), snapshot);
  writeFileSync(join(legacyBackup, 'manifest.json'), JSON.stringify({
    version: 1, file: databaseFile, sha256: sha256(snapshot), created: new Date().toISOString()
  }));
  const restored = join(w.root, 'legacy-restored');
  assert.equal((await verifyBackup(w.config, legacyBackup, restored)).auditEvents, 0);
  const upgraded = openStore({ ...w.config, dataDir: restored });
  try {
    assert.deepEqual(upgraded.db.prepare('SELECT id, counter, created, last_used FROM credentials').all().map(row => ({ ...row })),
      [{ id: 'legacy-id', counter: 6, created: null, last_used: null }]);
    assert.equal(upgraded.db.prepare("SELECT result FROM actions WHERE id = 'old'").get()?.result, null);
    assert.equal(upgraded.db.prepare("SELECT result FROM actions WHERE id = 'old-large'").get()?.result, null);
    assert.equal(new Gateway(upgraded, 0).get(owner, 'old-write').result, writeSentinel);
    assert.equal(upgraded.db.prepare('SELECT COUNT(*) AS n FROM core_migrations').get()?.n, migrations.length);
    for (const file of [upgraded.path, upgraded.path + '-wal']) {
      if (!existsSync(file)) continue;
      const bytes = readFileSync(file);
      assert.ok(!bytes.includes(sentinel) && !bytes.includes(writeSentinel));
    }
  } finally { upgraded.db.close(); }
});

test('vault encrypts different writes, validates AAD and keeps plaintext out of SQLite and its WAL', t => {
  const w = workspace(t);
  const store = openStore(w.config);
  try {
    const secret = 'fixture-vault-plain-789199';
    store.vault.set('one', secret);
    store.vault.set('two', secret);
    assert.equal(store.vault.get('one'), secret);
    assert.equal(store.vault.get('two'), secret);
    assert.notEqual(store.db.prepare("SELECT sealed FROM vault WHERE id = 'one'").get()?.sealed,
      store.db.prepare("SELECT sealed FROM vault WHERE id = 'two'").get()?.sealed);
    store.vault.set('one', secret);
    assert.equal(store.vault.list()[0].version, 2);
    assert.doesNotMatch(JSON.stringify(store.vault.list()), /sealed|fixture-vault/);
    for (const path of [store.path, store.path + '-wal']) assert.equal(readFileSync(path).includes(secret), false);
    store.db.exec("UPDATE vault SET sealed = (SELECT sealed FROM vault WHERE id = 'one') WHERE id = 'two'");
    assert.throws(() => store.vault.get('two'));
    assert.equal(store.vault.delete('two'), true);
    assert.equal(store.vault.get('two'), undefined);
  } finally { store.db.close(); }
});

test('agent and vault maintenance commands preserve token and credential secrecy', t => {
  const w = workspace(t);
  const cli = (args: string[], input?: string) => spawnSync(process.execPath, ['src/cli.ts', ...args], {
    env: { SystemRoot: process.env.SystemRoot, ...w.env }, encoding: 'utf8', input, windowsHide: true
  });
  const defined = cli(['agent', 'create', 'fixture', '--actions', 'demo.read,demo.run']);
  assert.equal(defined.status, 0, defined.stderr);
  const token = defined.stdout.trim();
  assert.match(token, /^[\w-]{43}$/);
  const listed = cli(['agent', 'list']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.ok(!listed.stdout.includes(token));
  assert.deepEqual(JSON.parse(listed.stdout)[0].actions, ['demo.read', 'demo.run']);
  assert.equal(cli(['agent', 'revoke', 'fixture']).status, 0);
  assert.ok(JSON.parse(cli(['agent', 'list']).stdout)[0].revoked);
  const invalid = cli(['vault', 'set', 'fixture'], 'x'.repeat(65539));
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /64 KB/);
  const credential = JSON.stringify({ client_email:'fixture@example.com', private_key:'fixture-cli-secret-6688\n' + 'x'.repeat(2400) });
  const saved = cli(['vault', 'set', 'fixture'], credential + '\n');
  assert.equal(saved.status, 0, saved.stderr);
  assert.ok(!saved.stdout.includes(credential));
  const metadata = cli(['vault', 'list']);
  assert.equal(metadata.status, 0, metadata.stderr);
  assert.ok(!metadata.stdout.includes(credential));
  assert.equal(JSON.parse(metadata.stdout)[0].id, 'fixture');
  assert.equal(cli(['vault', 'delete', 'fixture']).status, 0);
  assert.deepEqual(JSON.parse(cli(['vault', 'list']).stdout), []);
});

const requireLinuxTests = process.env.PM_REQUIRE_LINUX_TESTS === '1';
test('POSIX master key permissions are enforced', { skip: !requireLinuxTests && process.platform === 'win32' ? 'POSIX file modes unavailable on Windows' : false }, t => {
  if (requireLinuxTests) assert.equal(process.platform, 'linux');
  const w = workspace(t);
  openStore(w.config).db.close();
  chmodSync(w.config.keyFile, 0o644);
  assert.throws(() => openStore(w.config), /0600/);
});

for (const [name, mutation] of [
  ['edit', "UPDATE audit SET summary = 'changed' WHERE seq = 1"],
  ['middle deletion', 'DELETE FROM audit WHERE seq = 2'],
  ['tail truncation', 'DELETE FROM audit WHERE seq = 3'],
  ['removal of the signed head', 'DELETE FROM audit_head; DELETE FROM audit WHERE seq = 3'],
  ['insertion', 'INSERT INTO audit SELECT 4, time, actor, action, risk, transition, payload_hash, summary, mac FROM audit WHERE seq = 1'],
  ['reordering', 'UPDATE audit SET seq = 4 WHERE seq = 1; UPDATE audit SET seq = 1 WHERE seq = 2; UPDATE audit SET seq = 2 WHERE seq = 4']
]) test('audit detects ' + name + ' after triggers are removed', t => {
  const w = workspace(t);
  const store = openStore(w.config);
  try {
    for (const id of ['one', 'two', 'three']) createAgent(store, id, ['demo.read']);
    assert.equal(store.audit.verify(), 3);
    assert.throws(() => store.db.exec("UPDATE audit SET summary = 'blocked'"));
    assert.throws(() => store.db.exec('DELETE FROM audit'));
    store.db.exec('DROP TRIGGER audit_no_update; DROP TRIGGER audit_no_delete');
    store.db.exec(mutation);
    assert.throws(() => store.audit.verify(), /操作紀錄驗證失敗/);
  } finally { store.db.close(); }
  assert.throws(() => openStore(w.config), /操作紀錄驗證失敗/);
});

test('online SQLite backup verifies and restores data, rejects a wrong key and leaves non-empty targets intact', async t => {
  const w = workspace(t);
  const store = openStore(w.config);
  const target = join(w.root, 'restored');
  const denied = join(w.root, 'occupied');
  mkdirSync(denied);
  writeFileSync(join(denied, 'keep.txt'), 'unchanged');
  const wrongKey = join(w.root, 'wrong.key');
  writeFileSync(wrongKey, randomBytes(32), { mode: 0o600 });
  let source: string;
  try {
    store.vault.set('fixture', 'secret in test');
    createAgent(store, 'backup-test', ['demo.read']);
    source = await createBackup(w.config, store);
  } finally { store.db.close(); }
  assert.equal((await verifyBackup(w.config, source)).auditEvents, 1);
  await assert.rejects(verifyBackup(w.config, source, denied), /已有檔案/);
  assert.equal(readFileSync(join(denied, 'keep.txt'), 'utf8'), 'unchanged');
  await assert.rejects(verifyBackup({ ...w.config, keyFile: wrongKey }, source, target), /主金鑰與資料庫不相符/);
  await verifyBackup(w.config, source, target);
  assert.throws(() => openStore({ ...w.config, dataDir: target, keyFile: wrongKey }), /主金鑰與資料庫不相符/);
  const restored = openStore({ ...w.config, dataDir: target });
  try {
    assert.equal(restored.vault.get('fixture'), 'secret in test');
    assert.equal(restored.audit.verify(), 1);
  } finally { restored.db.close(); }
  const manifest = join(source, 'manifest.json');
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace(/"sha256":"[a-f0-9]+"/, '"sha256":"' + '0'.repeat(64) + '"'));
  await assert.rejects(verifyBackup(w.config, source), /驗證清單與資料庫不符/);
});

test('local retention keeps the newest fourteen verified backups and preserves unrelated directories', async t => {
  const w = workspace(t);
  const store = openStore(w.config);
  const root = join(w.config.dataDir, 'backups');
  const manual = join(root, '2000-01-01Tmanual');
  const corrupt = join(root, '2099-01-01T00-00-00.000Z-00000000-0000-4000-8000-000000000001');
  mkdirSync(manual, { recursive: true });
  mkdirSync(corrupt);
  writeFileSync(join(manual, 'keep.txt'), 'keep');
  try {
    createAgent(store, 'retention', ['demo.read']);
    const generated = [];
    for (let index = 0; index < 16; index++) generated.push(await createBackup(w.config, store));
    const newest = [...generated].sort().slice(-14);
    for (const path of generated) assert.equal(existsSync(path), newest.includes(path));
    assert.equal(readdirSync(root).length, 16);
    assert.equal(readFileSync(join(manual, 'keep.txt'), 'utf8'), 'keep');
    assert.ok(existsSync(corrupt));
    assert.equal((await verifyBackup(w.config, newest.at(0))).auditEvents, 1);
    const older = join(root, '2002-01-01T00-00-00.000Z-00000000-0000-4000-8000-000000000002');
    cpSync(newest.at(0)!, older, { recursive: true });
    store.db.exec("DROP TRIGGER audit_no_update; UPDATE audit SET summary = 'invalid';");
    await assert.rejects(createBackup(w.config, store), /操作紀錄驗證失敗/);
    assert.ok(existsSync(older));
  } finally { store.db.close(); }
});

const resticMissing = (spawnSync('restic', ['version'], { windowsHide: true }).error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
test('restic backup and restore use a local encrypted repository', { skip: resticMissing && !requireLinuxTests ? 'restic binary absent' : false }, async t => {
  assert.equal(resticMissing, false, 'restic must be installed when PM_REQUIRE_LINUX_TESTS=1');
  const w = workspace(t);
  const passwordFile = join(w.root, 'restic-password');
  const repository = join(w.root, 'repository');
  writeFileSync(passwordFile, 'test-only-password\n', { mode: 0o600 });
  const config = { ...w.config, restic: { passwordFile, repository } };
  const init = spawnSync('restic', ['init'], { windowsHide: true, env: { ...process.env,
    RESTIC_PASSWORD_FILE: passwordFile, RESTIC_REPOSITORY: repository } });
  assert.equal(init.status, 0, String(init.stderr));
  const store = openStore(config);
  try {
    createAgent(store, 'restic-test', ['demo.read']);
    assert.equal(await createBackup(config, store), 'restic');
  } finally { store.db.close(); }
  const target = join(w.root, 'restored');
  assert.equal((await verifyBackup(config, undefined, target)).auditEvents, 1);
  const restored = openDb(join(target, databaseFile), true);
  try {
    assert.equal(new Audit(restored, readFileSync(config.keyFile)).verify(), 1);
  } finally { restored.close(); }
});

test('legacy filename, snapshot and encrypted rows survive atomic re-key and a second open', async t => {
  const { config, root } = workspace(t);
  const legacy = 'pmeverything', file = legacy + '.sqlite';
  const store = openStore(config);
  const { db, key } = store;
  const encrypt = (purpose: string, aad: string) => seal(derive(key, purpose, legacy), aad, aad);
  const proof = (name: string) => createHmac('sha256', derive(key, 'key-proof', name)).update(name).digest('hex');
  db.prepare("UPDATE settings SET value=? WHERE key='key_proof'").run(proof(legacy));
  db.exec('DELETE FROM audit_head');
  const audit = new Audit(db, key, legacy);
  audit.initialize();
  audit.append({actor:'owner', action:'legacy', risk:'read', transition:'succeeded', payload_hash:null, summary:'測試'});
  db.prepare('INSERT INTO vault VALUES (?,?,?,1)').run('v', 2, encrypt('vault', '["v",2]'));
  db.prepare("INSERT INTO actions(id,actor,name,risk,state,payload,payload_hash,summary,created,result,undo_data) VALUES ('a','owner','demo','reversible','succeeded',?,'','',1,?,?)")
    .run(...['a','a:result','a:undo'].map(aad => encrypt('actions', aad)));
  db.prepare("INSERT INTO push_devices(id,endpoint_hash,sealed,label,created) VALUES ('d','hash',?,'',1)").run(encrypt('push-devices','hash'));
  db.close();
  renameSync(store.path, join(config.dataDir, file));
  const backup = join(root,'snapshot');
  mkdirSync(backup);
  const bytes = readFileSync(join(config.dataDir,file));
  writeFileSync(join(backup,file), bytes);
  writeFileSync(join(backup,'manifest.json'), JSON.stringify({version:1,file,sha256:sha256(bytes),created:new Date().toISOString()}));
  const restored = join(root,'restored');
  assert.equal((await verifyBackup(config, backup, restored)).auditEvents,1);
  assert.deepEqual(readFileSync(join(backup,file)), bytes);
  const damaged = openDb(join(restored,databaseFile));
  damaged.exec("UPDATE push_devices SET sealed='broken'");
  damaged.close();
  assert.throws(() => openStore({...config,dataDir:restored}));
  const rolledBack = openDb(join(restored,databaseFile),true);
  assert.equal(rolledBack.prepare("SELECT value FROM settings WHERE key='key_proof'").get()?.value,proof(legacy));
  assert.equal(unseal(derive(key,'vault',legacy),'["v",2]',String(rolledBack.prepare('SELECT sealed FROM vault').get()?.sealed)), '["v",2]');
  new Audit(rolledBack,key,legacy).verify();
  rolledBack.close();
  let ciphertext;
  for (let attempt=0; attempt<2; attempt++) {
    const migrated = openStore(config);
    try {
      assert.equal(existsSync(join(config.dataDir,file)),false);
      assert.equal(migrated.vault.get('v'),'["v",2]');
      assert.equal(migrated.audit.verify(),1);
      assert.equal(migrated.db.prepare("SELECT value FROM settings WHERE key='key_proof'").get()?.value,proof('pimo'));
      const row = migrated.db.prepare('SELECT payload,result,undo_data FROM actions').get()!;
      for (const [column,aad] of [['payload','a'],['result','a:result'],['undo_data','a:undo']]) {
        assert.equal(unseal(derive(key,'actions'),aad,String(row[column])),aad);
      }
      const device = migrated.db.prepare('SELECT sealed FROM push_devices').get()!;
      assert.equal(unseal(derive(key,'push-devices'),'hash',String(device.sealed)),'hash');
      if (attempt) assert.equal(device.sealed,ciphertext);
      ciphertext = device.sealed;
    } finally { migrated.db.close(); }
  }
});

test('empty environment variables use defaults and exercise requires an HTTPS origin', () => {
  const empty = Object.fromEntries(['PM_DATA_DIR','PM_MASTER_KEY_FILE','PM_HOST','PM_PORT','PM_ORIGIN','PM_RP_ID','PM_BIBLE_DATA_DIR',
    'PM_EXERCISE_ORIGIN','PM_BIBLE_CALENDAR_ID','PM_PUSH_HOSTS','PM_MODULES_DIR','PM_DEPLOY_DIR','PM_APPROVAL_DELAY_MS',
    'RESTIC_REPOSITORY','RESTIC_PASSWORD_FILE'].map(key=>[key,'']));
  assert.deepEqual(loadConfig(empty),loadConfig({}));
  for (const origin of ['http://exercise.example.com','https://exercise.example.com/path','https://user@exercise.example.com','https://exercise.example.com?x=1']) {
    assert.throws(()=>loadConfig({PM_EXERCISE_ORIGIN:origin}),/PM_EXERCISE_ORIGIN/);
  }
});
