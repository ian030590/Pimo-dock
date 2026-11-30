import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import '../modules/files/index.ts';
import { owner } from '../src/core/agents.ts';
import { harness } from './fixtures/harness.ts';

test('files gateway searches locations, exports CSV, and guards reversible changes by revision', async t => {
  const { store, gateway } = await harness(t, { PM_MODULES_DIR: fileURLToPath(new URL('../modules/', import.meta.url)) });
  const submit = (name: string, input: unknown) => gateway.submit(owner, 'files.' + name, input);
  const list = (input = {}) => gateway.read('files.list', input);
  const original = { name: '報價,"原本"', path: '/Archive/報價', kind: 'NAS', collection: '公司',
    tags: ['Budget'], note: '=SUM(1)\n二月', starred: true };
  const created = await submit('create', original);
  const [before] = await list();
  assert.equal(before.source, null);
  assert.equal(before.source_id, null);
  await submit('create', { name: '備份', kind: 'Google Drive', path: 'HTTPS://drive.google.com/example' });
  assert.equal((await list())[0].id, before.id);
  for (const q of ['報價', 'archive', 'budget', '二月'])
    assert.deepEqual(await list({ q, kind: 'NAS', collection: '公司' }), [before]);
  for (const filter of [{ q: '%' }, { kind: 'Dropbox' }, { kind: 'NAS', collection: '' }])
    assert.deepEqual(await list(filter), []);
  assert.equal((await list({ collection: '' })).length, 1);
  const { csv } = await gateway.read('files.export');
  for (const text of ['"報價,""原本"""', '"\'=SUM(1)\n二月"', 'Google Drive', 'Budget', '\r\n']) assert.ok(csv.includes(text));
  const target = { id: before.id, updated: before.updated };
  const edited = await submit('edit', { ...original, ...target, name: '最新版' });
  const [current] = await list({ q: '最新版' });
  for (const op of ['delete', 'toggle']) assert.equal((await submit(op, target)).error, 'action_conflict');
  assert.equal((await submit('edit', { ...original, ...target })).error, 'action_conflict');
  const toggled = await submit('toggle', { id: before.id, updated: current.updated });
  const [unstarred] = await list({ q: '最新版' });
  assert.equal(unstarred.starred, false);
  const removed = await submit('delete', { id: before.id, updated: unstarred.updated });
  assert.deepEqual(await list({ kind: 'NAS' }), []);
  for (const [receipt, expected] of [[removed, unstarred], [toggled, current], [edited, before]]) {
    assert.equal((await gateway.undo(receipt.id)).undoState, 'succeeded');
    assert.deepEqual(await list({ kind: 'NAS' }), [expected]);
  }
  assert.equal((await gateway.undo(created.id)).undoState, 'succeeded');
  assert.deepEqual(await list({ kind: 'NAS' }), []);
  for (const invalid of [{ name: ' ' }, { kind: 'ftp' }, { path: '' }, { path: 'http:///' }, { path: 'https://bad host' },
    { tags: ['a，b'] }, { starred: 1 }, { source: 'sync' }, { source_id: 'abc' }, { extra: true }])
    await assert.rejects(submit('create', { ...original, ...invalid }), { code: 'invalid_input' });
  await assert.rejects(list({ kind: 'cloud' }), { code: 'invalid_input' });
  const db = store.db;
  assert.throws(() => db.prepare("UPDATE m_files_entries SET source='sync'").run(), /CHECK/);
  db.prepare("UPDATE m_files_entries SET source='sync', source_id='1'").run();
  await submit('create', original);
  assert.throws(() => db.prepare("UPDATE m_files_entries SET source='sync', source_id='1' WHERE source IS NULL").run(), /UNIQUE/);
});
