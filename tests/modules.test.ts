import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { owner } from '../src/core/agents.ts';
import { openRuntime } from '../src/core/runtime.ts';
import { migrateModule, useModuleDb } from '../src/db/module-db.ts';
import { fixtureModule, workspace } from './fixtures/harness.ts';

const zod = new URL('../node_modules/zod/index.js', import.meta.url).href;
const source = `
import { z } from ${JSON.stringify(zod)};
export const actions = {
  'sample.add': {
    risk: 'reversible', schema: z.string(), describe: value => '新增 ' + value,
    run(value, { db }) {
      const result = db.prepare('INSERT INTO m_sample_items(value) VALUES (?)').run(value);
      return { result: value, undo: Number(result.lastInsertRowid) };
    },
    undo(id, { db }) { db.prepare('DELETE FROM m_sample_items WHERE id = ?').run(id); }
  },
  'sample.read': {
    risk: 'read', schema: z.null(), describe: () => '讀取項目',
    run(_, { db }) { return { result: db.prepare('SELECT value FROM m_sample_items').all() }; }
  }
};`;

test('modules load independently, keep data disabled, and persist state and applied migrations', async t => {
  const w = workspace(t);
  fixtureModule(w.config.modulesDir, 'sample', source,
    [{ name: 'sample.add', risk: 'reversible' }, { name: 'sample.read', risk: 'read' }],
    'CREATE TABLE m_sample_items (id INTEGER PRIMARY KEY, value TEXT UNIQUE); CREATE INDEX m_sample_value ON m_sample_items (value);');
  fixtureModule(w.config.modulesDir, 'broken', 'throw new Error("private fixture path")', []);
  fixtureModule(w.config.modulesDir, 'bad-db', 'export const actions = {}', [],
    'CREATE TABLE "m_bad-db_owned" (value TEXT); CREATE TABLE forbidden_object (value TEXT);');
  fixtureModule(w.config.modulesDir, 'bad-fk', 'export const actions = {}', [],
    'CREATE TABLE "m_bad-fk_items" (value TEXT REFERENCES credentials(id));');
  const collision = join(w.config.modulesDir, 'collision');
  mkdirSync(collision);
  writeFileSync(join(collision, 'module.json'), readFileSync(join(w.config.modulesDir, 'sample', 'module.json')));
  const readOnly = join(w.config.modulesDir, 'readonly');
  fixtureModule(w.config.modulesDir, 'readonly', source.replaceAll('sample', 'readonly'),
    [{ name: 'readonly.add', risk: 'reversible' }]);
  const manifest = join(readOnly, 'module.json');
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), capabilities: { readOnly: true } }));
  let runtime = await openRuntime(w.config);
  try {
    const listing = runtime.modules.list();
    assert.deepEqual(listing.map(({ id, enabled }) => [id, enabled]), [
      ['bad-db', false], ['bad-fk', false], ['broken', false], ['collision', false], ['readonly', false], ['sample', true]
    ]);
    assert.doesNotMatch(JSON.stringify(listing), /private fixture/);
    assert.equal(runtime.store.db.prepare("SELECT name FROM sqlite_schema WHERE name = 'm_bad-db_owned'").get(), undefined);
    const added = await runtime.gateway.submit(owner, 'sample.add', '保留');
    assert.equal(added.state, 'succeeded');
    await runtime.gateway.submit(owner, 'system.module.disable', { id: 'sample' });
    await assert.rejects(runtime.gateway.submit(owner, 'sample.add', '禁止'), { code: 'action_disabled' });
  } finally { runtime.store.db.close(); }
  runtime = await openRuntime(w.config);
  try {
    assert.equal(runtime.modules.enabled('sample'), false);
    await runtime.gateway.submit(owner, 'system.module.enable', { id: 'sample' });
    assert.deepEqual((await runtime.gateway.submit(owner, 'sample.read', null)).result, [{ value: '保留' }]);
    assert.equal(runtime.store.db.prepare("SELECT count(*) AS n FROM module_migrations WHERE module_id = 'sample'").get()?.n, 1);
  } finally { runtime.store.db.close(); }

  writeFileSync(join(w.config.modulesDir, 'sample', 'migrations', '0001_init.sql'), 'CREATE TABLE m_sample_replaced (value TEXT);');
  runtime = await openRuntime(w.config);
  try {
    assert.ok(runtime.modules.list().find(row => row.id === 'sample')?.error);
    await assert.rejects(runtime.gateway.submit(owner, 'sample.read', null), { code: 'action_disabled' });
  } finally { runtime.store.db.close(); }
});

test('module database authorizer permits its own data and blocks core, sibling, ATTACH, PRAGMA and writes from read actions', async t => {
  const w = workspace(t);
  const runtime = await openRuntime(w.config);
  try {
    runtime.store.db.exec('CREATE TABLE m_lab_items (id INTEGER); CREATE TABLE "m_lab-other_items" (id INTEGER);');
    await useModuleDb(runtime.store.path, 'lab', false, db => {
      db.exec('INSERT INTO m_lab_items VALUES (7)');
      assert.equal(db.prepare('SELECT id FROM m_lab_items').get()?.id, 7);
      for (const sql of [
        'SELECT * FROM settings', 'SELECT * FROM "m_lab-other_items"', 'DELETE FROM audit',
        "ATTACH ':memory:' AS fixture", 'PRAGMA user_version = 1', 'SELECT * FROM pragma_table_info(\'settings\')'
      ]) assert.throws(() => db.exec(sql), /not authorized|prohibited|vtable constructor failed/);
    });
    await useModuleDb(runtime.store.path, 'lab', true, db => {
      assert.equal(db.prepare('SELECT id FROM m_lab_items').get()?.id, 7);
      assert.throws(() => db.exec('UPDATE m_lab_items SET id = 8'), /not authorized/);
    });
  } finally { runtime.store.db.close(); }
});

test('module queries allow aggregates, joins and subqueries only on own tables in both connection modes', async t => {
  const w = workspace(t);
  const runtime = await openRuntime(w.config);
  try {
    runtime.store.db.exec(`
      CREATE TABLE m_e2e_sent (bucket TEXT, v INTEGER);
      CREATE TABLE m_e2e_labels (bucket TEXT, label TEXT);
      CREATE TABLE m_peer_sent (bucket TEXT, v INTEGER);
      INSERT INTO m_e2e_sent VALUES ('a', 2), ('a', 3), ('a', NULL), ('b', 7);
      INSERT INTO m_e2e_labels VALUES ('a', 'Alpha'), ('b', 'Beta');
      INSERT INTO m_peer_sent VALUES ('a', 100);
    `);
    const queries: [(table: string, value: string, bucket: string) => string, object[]][] = [
      [table => `SELECT COUNT(*) AS n FROM main.${table}`, [{ n: 4 }]],
      [(table, value) => `SELECT COUNT(${value}) AS n FROM ${table}`, [{ n: 3 }]],
      [(table, value) => `SELECT SUM(${value}) AS n FROM ${table}`, [{ n: 12 }]],
      [(table, value, bucket) =>
        `SELECT ${bucket} AS group_name, SUM(${value}) AS n FROM ${table} GROUP BY ${bucket} ORDER BY n DESC`,
      [{ group_name: 'b', n: 7 }, { group_name: 'a', n: 5 }]],
      [(table, value, bucket) => `SELECT labels.label, SUM(sent.${value}) AS n
        FROM ${table} AS sent JOIN m_e2e_labels AS labels ON labels.bucket = sent.${bucket}
        GROUP BY labels.label ORDER BY n DESC`, [{ label: 'Beta', n: 7 }, { label: 'Alpha', n: 5 }]],
      [table => `SELECT (SELECT COUNT(*) FROM ${table}) AS n`, [{ n: 4 }]]
    ];
    for (const readOnly of [true, false]) {
      await useModuleDb(runtime.store.path, 'e2e', readOnly, db => {
        for (const [query, expected] of queries) {
          assert.deepEqual(db.prepare(query('m_e2e_sent', 'v', 'bucket')).all().map(row => ({ ...row })), expected);
          assert.throws(() => db.prepare(query('settings', 'value', 'key')).all(), /not authorized|prohibited/);
          assert.throws(() => db.prepare(query('m_peer_sent', 'v', 'bucket')).all(), /not authorized|prohibited/);
        }
        assert.throws(() => db.prepare('SELECT COUNT(*) FROM settings').get(), /not authorized/);
      });
    }
  } finally { runtime.store.db.close(); }
});

test('module migrations backfill and rebuild own tables and roll back writes to other tables', async t => {
  const w = workspace(t);
  const runtime = await openRuntime(w.config);
  try {
    const { db, path } = runtime.store;
    db.exec("CREATE TABLE m_peer_item (value TEXT); INSERT INTO m_peer_item VALUES ('peer')");
    const backfill = { name: '0001_backfill.sql', source: `
      CREATE TABLE m_mig_item (value TEXT);
      INSERT INTO m_mig_item VALUES ('a'), ('delete');
      ALTER TABLE m_mig_item ADD COLUMN note TEXT;
      UPDATE m_mig_item SET note = 'b';
      DELETE FROM m_mig_item WHERE value = 'delete';
    ` };
    const rebuild = { name: '0002_rebuild.sql', source: `
      CREATE TABLE m_mig_rebuilt (value TEXT PRIMARY KEY, note TEXT NOT NULL);
      INSERT INTO m_mig_rebuilt SELECT value, note FROM m_mig_item;
      DROP TABLE m_mig_item;
      ALTER TABLE m_mig_rebuilt RENAME TO m_mig_item;
    ` };
    migrateModule(path, 'mig', [backfill]);
    const items = () => db.prepare('SELECT value, note FROM m_mig_item').all().map(row => ({ ...row }));
    assert.deepEqual(items(), [{ value: 'a', note: 'b' }]);
    migrateModule(path, 'mig', [backfill, rebuild]);
    assert.deepEqual(items(), [{ value: 'a', note: 'b' }]);
    assert.throws(() => db.exec("INSERT INTO m_mig_item VALUES ('missing-note', NULL)"), /NOT NULL/);
    const settings = db.prepare('SELECT key, value FROM settings ORDER BY key').all();
    for (const statement of [
      "INSERT INTO settings VALUES ('fixture', 'changed')", "UPDATE settings SET value = 'changed'", 'DELETE FROM settings',
      "INSERT INTO m_peer_item VALUES ('changed')", "UPDATE m_peer_item SET value = 'changed'", 'DELETE FROM m_peer_item'
    ]) {
      assert.throws(() => migrateModule(path, 'mig', [backfill, rebuild, {
        name: '0003_denied.sql',
        source: `INSERT INTO m_mig_item VALUES ('rollback', 'me'); ${statement};`
      }]), /not authorized|prohibited/);
      assert.deepEqual(items(), [{ value: 'a', note: 'b' }]);
      assert.deepEqual(db.prepare('SELECT key, value FROM settings ORDER BY key').all(), settings);
      assert.equal(db.prepare('SELECT value FROM m_peer_item').get()?.value, 'peer');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM m_peer_item').get()?.n, 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM module_migrations WHERE module_id = 'mig'").get()?.n, 2);
    }
  } finally { runtime.store.db.close(); }
});

test('module schema upgrades support local changes and roll back forbidden or out-of-prefix changes', async t => {
  const w = workspace(t);
  const ids = ['good', 'sibling', 'escaped', 'collision', 'altercore', 'dropcore', 'altersibling', 'dropsibling', 'view', 'trigger'];
  for (const id of ids) fixtureModule(w.config.modulesDir, id, 'export const actions = {};', [],
    `CREATE TABLE m_${id}_items (value TEXT UNIQUE); CREATE INDEX m_${id}_value ON m_${id}_items(value);`);
  let runtime = await openRuntime(w.config);
  const outside = (db: typeof runtime.store.db) => db.prepare(
    "SELECT * FROM sqlite_schema WHERE tbl_name IN ('settings', 'm_sibling_items') ORDER BY name"
  ).all();
  let before;
  try {
    assert.ok(runtime.modules.list().every(module => module.enabled));
    runtime.store.db.exec("INSERT INTO m_good_items VALUES ('kept'); INSERT INTO m_sibling_items VALUES ('sibling')");
    before = outside(runtime.store.db);
  } finally { runtime.store.db.close(); }

  const upgrade = (id: string, sql: string) =>
    writeFileSync(join(w.config.modulesDir, id, 'migrations', '0002_upgrade.sql'), sql);
  upgrade('good', `ALTER TABLE m_good_items ADD COLUMN quantity INTEGER CHECK(quantity > 0);
    ALTER TABLE m_good_items RENAME TO m_good_stock;
    ALTER TABLE m_good_stock RENAME COLUMN value TO label;
    ALTER TABLE m_good_stock ADD COLUMN discard TEXT;
    ALTER TABLE m_good_stock DROP COLUMN discard;
    DROP INDEX m_good_value;
    CREATE TABLE m_good_discard (value TEXT);
    DROP TABLE m_good_discard;`);
  for (const [id, sql] of [
    ['escaped', 'ALTER TABLE m_escaped_items RENAME TO no_prefix'],
    ['collision', 'ALTER TABLE m_collision_items RENAME TO settings'],
    ['altercore', 'ALTER TABLE settings ADD COLUMN extra TEXT'],
    ['dropcore', 'DROP TABLE settings'],
    ['altersibling', 'ALTER TABLE m_sibling_items ADD COLUMN extra TEXT'],
    ['dropsibling', 'DROP TABLE m_sibling_items'],
    ['view', 'CREATE VIEW m_view_entries AS SELECT value FROM m_view_items'],
    ['trigger', 'CREATE TRIGGER m_trigger_entries AFTER INSERT ON m_trigger_items BEGIN SELECT 1; END']
  ]) upgrade(id, `ALTER TABLE m_${id}_items ADD COLUMN rollback_check TEXT; ${sql}`);

  runtime = await openRuntime(w.config);
  try {
    const db = runtime.store.db;
    assert.deepEqual(runtime.modules.list().filter(module => module.enabled).map(module => module.id), ['good', 'sibling']);
    assert.deepEqual(outside(db), before);
    assert.equal(db.prepare('SELECT value FROM m_sibling_items').get()?.value, 'sibling');
    assert.equal(db.prepare('SELECT label, quantity FROM m_good_stock').get()?.label, 'kept');
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('m_good_value', 'm_good_discard', 'no_prefix')").get(), undefined);
    for (const id of ids.filter(id => id !== 'good' && id !== 'sibling')) {
      assert.deepEqual(db.prepare('SELECT name FROM pragma_table_info(?)').all(`m_${id}_items`).map(row => row.name), ['value'], id);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM module_migrations WHERE module_id = ?').get(id)?.n, 1);
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM module_migrations WHERE module_id = 'good'").get()?.n, 2);
  } finally { runtime.store.db.close(); }
});
