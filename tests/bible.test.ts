import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { syntheticBible } from './fixtures/bible.ts';
import { loadReading } from '../modules/bible/reading.ts';
import { owner } from '../src/core/agents.ts';
import { harness, workspace } from './fixtures/harness.ts';

test('365 daily passages span the canon exactly once', t => {
  const { passage } = loadReading(syntheticBible(workspace(t).root));
  const plan = Array.from({ length: 365 }, (_, i) => passage(i + 1));
  assert.equal(plan.filter(p => p.refs.length === 4).length, 94);
  assert.equal(plan.filter(p => p.refs.length === 3).length, 271);
  assert.equal(new Set(plan.flatMap(p => p.refs.map(r => r.book + r.chapter))).size, 1189);
  assert.equal(plan[0].label, '創世記 1–4');
  assert.equal(plan.at(-1)?.refs.at(-1)?.book, 'Rev');
  assert.equal(plan.at(-1)?.refs.at(-1)?.chapter, 22);
  assert.ok(plan.some(p => p.label.includes('–出埃及記')));
});

test('cycle boundaries, verse snapshots, revisions, undo, progress and export', async t => {
  const { gateway } = await harness(t, { PM_MODULES_DIR: fileURLToPath(new URL('../modules/', import.meta.url)) });
  const date = '2026-11-26', next = '2027-11-26';
  const read = (name: string, d = date) => gateway.read('bible.' + name, { date: d });
  const submit = (name: string, input: unknown) => gateway.submit(owner,'bible.' + name,input);
  const day = await read('day');
  assert.equal(day.chapters.length, 4);
  assert.equal(day.cycle,date);
  assert.equal((await read('day',next)).cycle,null);
  const data = { date, expectedRev: 0, feeling: '為什麼？', priority: '', lesson: '' };
  assert.equal((await submit('save',{ ...data, ref: { book: 'Gen', chapter: 5, verse: 1 } })).error,'invalid_input');
  assert.equal((await submit('save',{ ...data, ref: { book: 'Gen', chapter: 1, verse: 99 } })).error,'invalid_input');
  for (const invalid of [{ expectedRev: -1 }, { date: '2026-02-30' }, { text: '偽造' }])
    await assert.rejects(submit('save',{ ...data, ...invalid }), { code: 'invalid_input' });
  const partial = await submit('save',data);
  assert.equal((await read('day')).note.complete,false);
  assert.equal((await submit('clear',{ date, expectedRev: 0 })).error,'action_conflict');
  const saved = await submit('save',{ ...data, ref: { book: 'Gen', chapter: 1, verse: 1 }, expectedRev: 1, priority: '閱讀', lesson: '聆聽' });
  const n = (await read('day')).note;
  assert.equal(n.text,day.chapters[0].verses[0][1]);
  assert.equal(n.complete,true);
  const clock = t.mock.method(Date, 'now', () => Date.parse('2026-11-26T16:00:00Z'));
  assert.deepEqual(await read('progress'),{ cycle: date, day: 2, completed: 1, behind: 0, streak: 1 });
  clock.mock.mockImplementation(() => Date.parse('2026-11-27T16:00:00Z'));
  assert.deepEqual(await read('progress'),{ cycle: date, day: 3, completed: 1, behind: 1, streak: 0 });
  clock.mock.restore();
  assert.match((await read('export')).markdown,/創世記 1:1/);
  assert.equal((await gateway.undo(partial.id)).undoState,'needs_attention');
  const cleared = await submit('clear',{ date, expectedRev: 2 });
  assert.equal((await read('export')).markdown,'');
  assert.equal((await gateway.undo(cleared.id)).undoState,'succeeded');
  assert.deepEqual((await read('day')).note,{ ...n, rev: 4 });
  assert.equal((await gateway.undo(saved.id)).undoState,'needs_attention');
  assert.equal((await submit('start',{ startDate: '2027-11-25' })).error,'action_conflict');
  const started = await submit('start',{ startDate: next });
  assert.equal((await read('day',next)).day,1);
  const later = await submit('save',{ ...data, date: next });
  assert.equal((await gateway.undo(later.id)).undoState,'succeeded');
  assert.equal((await gateway.undo(started.id)).undoState,'succeeded');
  assert.equal((await read('day',next)).cycle,null);
});

test('verse highlights and notes survive cycle changes and undo atomically', async t => {
  const { gateway } = await harness(t, { PM_MODULES_DIR: fileURLToPath(new URL('../modules/', import.meta.url)) });
  const verses = [1,2].map(verse => ({ book:'Gen', chapter:1, verse }));
  const submit = (name: string, input: unknown) => gateway.submit(owner,'bible.' + name,input);
  const marks = async (date = '2026-11-26') => (await gateway.read('bible.day',{date})).marks;
  const first = await submit('mark',{verses,color:'yellow'});
  const yellow = verses.map(r => ({...r,color:'yellow',note:''}));
  assert.deepEqual(await marks(),yellow);
  for (const color of ['green','blue','pink','orange','purple']) {
    const changed = await submit('mark',{verses,color});
    assert.deepEqual(await marks(),yellow.map(r => ({...r,color})));
    assert.equal((await gateway.undo(changed.id)).undoState,'succeeded');
  }
  const saved = await submit('note',{verses,note:' 經文筆記 '});
  await submit('start',{startDate:'2027-11-26'});
  const annotated = yellow.map(r => ({...r,note:'經文筆記'}));
  assert.deepEqual(await marks('2027-11-26'),annotated);
  const cleared = await submit('mark',{verses,color:null});
  assert.deepEqual(await marks(),annotated.map(r => ({...r,color:null})));
  const removed = await submit('note',{verses,note:''});
  assert.deepEqual(await marks(),[]);
  for (const receipt of [removed,cleared,saved]) assert.equal((await gateway.undo(receipt.id)).undoState,'succeeded');
  assert.deepEqual(await marks(),yellow);
  for (const invalid of [{...verses[0], verse:999},{...verses[0],book:'../index'}]) {
    assert.equal((await submit('mark',{verses:[verses[0],invalid],color:'green'})).error,'invalid_input');
    assert.deepEqual(await marks(),yellow);
  }
  assert.equal((await gateway.undo(first.id)).undoState,'succeeded');
  assert.deepEqual(await marks(),[]);
});

test('missing and incomplete scripture data disable readings and reminders',async t=>{
  const {root}=workspace(t);
  for (const incomplete of [false,true]) {
    if (incomplete) {
      syntheticBible(root);
      const {unlinkSync}=await import('node:fs');
      unlinkSync(root+'/Rev.json.gz');
    }
    const h=await harness(t,{PM_MODULES_DIR:fileURLToPath(new URL('../modules/',import.meta.url)),PM_BIBLE_DATA_DIR:root});
    assert.equal(h.modules.list().find(m=>m.id==='bible')?.enabled,false);
    assert.equal(h.gateway.has('bible.day'),false);
    assert.equal(h.modules.schedules.has('bible'),false);
  }
});
