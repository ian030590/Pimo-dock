import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import '../modules/notes/index.ts';
import { owner } from '../src/core/agents.ts';
import { harness } from './fixtures/harness.ts';

test('notes actions search, export and undo through the gateway', async t => {
  const { store, gateway } = await harness(t, { PM_MODULES_DIR: fileURLToPath(new URL('../modules/', import.meta.url)) });
  const tables = store.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE '%notes%'").all();
  assert.deepEqual(tables.map(row => row.name), ['m_notes_entries']);
  const submit = (name: string, input: unknown) => gateway.submit(owner, 'notes.' + name, input);
  const list = (q = '') => gateway.read('notes.list', { q });
  const original = { title: '會議', body: '**決議**', tags: ['Work'], pinned: true };
  const created = await submit('create', original);
  const [before] = await list();
  await submit('create', { title: '購物', body: '米' });
  assert.deepEqual((await list()).map((n: {title: string}) => n.title), ['會議', '購物']);
  for (const q of ['會議', '決議', 'work']) assert.deepEqual(await list(q), [before]);
  assert.deepEqual(await list('%'), []);
  const edited = await submit('edit', { ...before, title: '新版', pinned: false });
  assert.equal((await list())[0].title, '新版');
  assert.equal((await submit('delete', { id: before.id, updated: before.updated })).error, 'action_conflict');
  const removed = await submit('delete', { id: before.id });
  assert.deepEqual(await list('新版'), []);
  assert.equal((await gateway.undo(removed.id)).undoState, 'succeeded');
  assert.equal((await list('新版'))[0].body, original.body);
  assert.equal((await gateway.undo(edited.id)).undoState, 'succeeded');
  assert.deepEqual((await list())[0], before);
  const { markdown } = await gateway.read('notes.export');
  for (const part of ['# 會議','已置頂','Work','**決議**','# 購物','米']) assert.ok(markdown.includes(part));
  assert.equal((await gateway.undo(created.id)).undoState, 'succeeded');
  assert.deepEqual(await list('會議'), []);
  for (const invalid of [{ title: ' ' }, { body: 1 }, { pinned: 1 }, { tags: [''] }, { extra: true }])
    await assert.rejects(submit('create', { ...original, ...invalid }), { code: 'invalid_input' });
  await assert.rejects(gateway.read('notes.list', { q: 1 }), { code: 'invalid_input' });
});
