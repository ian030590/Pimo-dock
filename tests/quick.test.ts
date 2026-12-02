import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { parseEntry } from '../modules/quick/index.ts';
import { createAgent, owner } from '../src/core/agents.ts';
import { enroll, harness } from './fixtures/harness.ts';

const moduleEnv = { PM_MODULES_DIR: fileURLToPath(new URL('../modules/', import.meta.url)) };

test('quick parser preserves todo text and parses exact thousandths, grouped digits and trailing units', () => {
  for (const [text, kind, label, amount_milli] of [
    ['午餐 120', 'expense', '午餐', 120000], ['午餐 NT$120', 'expense', '午餐', 120000],
    ['午餐 $ 120', 'expense', '午餐', 120000],
    ['便當 650 大卡', 'food', '便當', 650000], ['咖啡 1,200 元', 'expense', '咖啡', 1200000],
    ['第2 3', 'expense', '第2', 3000],
    ['點心 6卡', 'food', '點心', 6000],
    ['雞蛋 6KCAL', 'food', '雞蛋', 6000], ['麵包 5塊', 'expense', '麵包', 5000],
    ['上限 9007199254740.991', 'expense', '上限', Number.MAX_SAFE_INTEGER]
  ] as const) assert.deepEqual(parseEntry(text), { kind, label, amount_milli });
  for (const text of ['coffee 1e3', 'coffee 1/2', '５００', '買3個蘋果', '繳電話費', '$ 3', '里程 0 km', '票 -3元', '水 1.2345', '單價 1,20',
    '走路 ０．００１ 公里', '晨跑 2K', '跑步 3km', '運動', '運動 30', '跑步 3m', '超額 9007199254740.992']) {
    assert.deepEqual(parseEntry(text), { kind: 'todo', label: text, amount_milli: null });
  }
});

test('quick mutations and their undos preserve the entry through the real gateway', async t => {
  const { gateway, modules } = await harness(t, moduleEnv);
  assert.equal(modules.list().find(m => m.id === 'quick')?.enabled, true);
  const submit = (name: string, input: unknown, key?: string) => gateway.submit(owner, 'quick.' + name, input, key);
  const today = () => gateway.read('quick.today', {});
  const key = randomUUID();
  const added = await submit('add', { text: '  午餐 120  ' }, key);
  assert.equal(added.state, 'succeeded');
  assert.equal((await submit('add', { text: '  午餐 120  ' }, key)).id, added.id);
  const { id } = added.result as { id: string };
  const moved = await submit('reclassify', { id, kind: 'todo' });
  assert.equal((await today()).todos[0].label, '午餐 120');
  const completed = await submit('set-done', { id, done: true });
  const saved = (await today()).todos[0];
  assert.equal(saved.amount_milli, 120000);
  assert.equal(typeof saved.done_at, 'number');
  const removed = await submit('remove', { id });
  assert.deepEqual((await today()).todos, []);
  assert.equal((await gateway.undo(removed.id)).undoState, 'succeeded');
  assert.deepEqual((await today()).todos, [saved]);
  const undone = await submit('set-done', { id, done: false });
  assert.equal((await today()).todos[0].done_at, null);
  await gateway.undo(undone.id);
  assert.equal((await today()).todos[0].done_at, saved.done_at);
  await gateway.undo(completed.id);
  assert.equal((await today()).todos[0].done_at, null);
  await gateway.undo(moved.id);
  assert.deepEqual((await today()).lines.expense, [added.result]);
  assert.equal((await submit('set-done', { id, done: true })).error, 'invalid_input');
  const corrected = await submit('reclassify', { id, kind: 'food' });
  assert.equal((await today()).totals.food, '120');
  assert.equal((await gateway.undo(added.id)).error, 'action_conflict');
  assert.equal((await today()).totals.food, '120');
  assert.equal((await gateway.undo(corrected.id)).undoState, 'succeeded');
  assert.deepEqual((await today()).lines.food, []);
  await submit('remove', { id });
  const plain = await submit('add', { text: '打電話' });
  assert.equal((await submit('reclassify', { id: (plain.result as { id: string }).id, kind: 'expense' })).error, 'invalid_input');
  assert.equal((await submit('add', { text: '打電話', kind: 'food' })).error, 'invalid_input');
  for (const text of ['', '  ', 'a'.repeat(181), 'a\u0001b', '\t開會']) {
    await assert.rejects(submit('add', { text }), { code: 'invalid_input' });
  }
  for (const [name, input] of [['reclassify', { id, kind: 'food' }], ['set-done', { id, done: true }], ['remove', { id }]] as const) {
    assert.equal((await submit(name, input)).error, 'not_found');
  }
});

test('quick add splits purchases, preserves grouped amounts and undoes the whole batch', async t => {
  const { gateway } = await harness(t, moduleEnv);
  const add = (text: string, kind?: 'expense') => gateway.submit(owner, 'quick.add', { text, ...(kind && { kind }) });
  for (const separator of ['、', ',', '，', ';', '；', '\r\n', ' 、； ']) {
    const batch = await add('優酪乳20' + separator + '五十嵐50');
    assert.ok(Array.isArray(batch.result));
    assert.deepEqual(batch.result.map(r => [r.kind, r.text, r.label, r.amount_milli]), [
      ['expense', '優酪乳20', '優酪乳', 20000], ['expense', '五十嵐50', '五十嵐', 50000]
    ]);
    assert.deepEqual((await gateway.read('quick.today')).lines.expense, batch.result);
    assert.equal((await gateway.undo(batch.id)).undoState, 'succeeded');
    assert.deepEqual((await gateway.read('quick.today')).lines.expense, []);
  }
  assert.equal((await add('茶20、開會', 'expense')).error, 'invalid_input');
  assert.equal((await add('、；')).error, 'invalid_input');
  const single = await add('咖啡 1,200');
  assert.equal((single.result as { amount_milli: number }).amount_milli, 1200000);
  assert.equal((await gateway.read('quick.today')).totals.expense, '1200');
});

test('Taipei midnight separates receipt lines and completions while unfinished todos carry over', async t => {
  const { gateway } = await harness(t, moduleEnv);
  const midnight = Date.parse('2026-11-24T16:00:00Z');
  let now = midnight - 100;
  t.mock.method(Date, 'now', () => now++);
  const add = async (text: string) => (await gateway.submit(owner, 'quick.add', { text })).result as { id: string; day: string };
  const old = await add('昨天已完成');
  await gateway.submit(owner, 'quick.set-done', { id: old.id, done: true });
  const carried = await add('昨天未完成');
  const finishToday = await add('跨天完成');
  assert.equal((await add('昨天 9')).day, '2026-11-24');
  now = midnight;
  await gateway.submit(owner, 'quick.set-done', { id: finishToday.id, done: true });
  const fresh = await add('今天待辦');
  for (const text of ['首筆 9007199254740.991', '次筆 9007199254740.991', '飲食 0.001kcal']) {
    assert.equal((await add(text)).day, '2026-11-25');
  }
  const result = await gateway.read('quick.today', null);
  assert.deepEqual(result.totals, { expense: '18014398509481.982', food: '0.001' });
  assert.deepEqual(result.todos.map((row: { id: string }) => row.id), [carried.id, fresh.id, finishToday.id]);
  assert.equal(result.lines.expense.length, 2);
});

test('owner-only reads validate risk, input and availability without recording actions or audit entries', async t => {
  const h = await harness(t, moduleEnv);
  const { headers } = await enroll(h);
  const bearer = createAgent(h.store, 'reader', ['quick.today']);
  const get = (name: string, auth: Record<string, string> = headers) => h.call('/api/read/' + name, 'GET', undefined, auth);
  const counts = () => h.store.db.prepare('SELECT (SELECT COUNT(*) FROM actions) AS actions, (SELECT COUNT(*) FROM audit) AS events').get();
  const before = counts();
  assert.equal((await get('quick.today', {})).status, 401);
  assert.equal((await get('quick.today', { Authorization: 'Bearer ' + bearer })).status, 403);
  assert.equal((await get('quick.add')).status, 403);
  assert.equal((await get('not_an_action')).status, 400);
  await assert.rejects(h.gateway.read('quick.today', { extra: true }), { code: 'invalid_input' });
  const month = '2024-07';
  assert.equal((await (await get('quick.month?month=' + month)).json()).month, month);
  assert.equal((await get('quick.month?month=' + month, {})).status, 401);
  assert.equal((await get('quick.month?month=' + month, { Authorization: 'Bearer ' + bearer })).status, 403);
  h.gateway.register('sample.query', { risk: 'read', schema: z.record(z.string(), z.string()), describe: () => '',
    run: input => ({ result: input }) }, 'read');
  const eight = 'a=1&b=2&c=3&d=4&e=5&f=6&g=&h=%2B%26';
  assert.deepEqual(await (await get('sample.query?' + eight)).json(), Object.fromEntries(new URLSearchParams(eight)));
  for (const query of [eight + '&i=9', 'a=1&%61=2']) {
    const reply = await get('sample.query?' + query);
    assert.equal(reply.status, 400);
    assert.equal((await reply.json()).code, 'invalid_input');
  }
  h.gateway.register('sample.object', { risk: 'read', schema: z.strictObject({}), describe: () => '',
    run: () => ({ result: { token: 'private', value: 2 } }), redact: ['token'] }, 'read');
  assert.deepEqual(await (await get('sample.object')).json(), { token: '[已隱藏]', value: 2 });
  for (let i = 0; i < 2; i++) assert.deepEqual(await (await get('quick.today')).json(), {
    bankLocked: true, todos: [], lines: { expense: [], food: [] }, totals: { expense: '0', food: '0' }
  });
  assert.deepEqual(counts(), before);
  await h.gateway.submit(owner, 'system.module.disable', { id: 'quick' });
  assert.equal((await (await get('quick.today')).json()).code, 'action_disabled');
});

test('monthly receipts group quick and dated expenses in Taipei with exact day and month totals', async t => {
  const { gateway } = await harness(t, moduleEnv);
  let now = Date.parse('2026-12-31T15:59:59Z');
  t.mock.method(Date, 'now', () => now++);
  const add = async (name: string, input: unknown) => {
    const receipt = await gateway.submit(owner, name, input);
    assert.equal(receipt.state, 'succeeded');
    return receipt.result as { id: string; created_at: number };
  };
  const a = await add('quick.add', { text: '咖啡 0.1' });
  const b = await add('quick.add-expense', { day: '2026-12-31', label: '點心', amount: '0.200' });
  for (const text of ['跑步 2km', '晚餐 300大卡', '買牛奶']) await add('quick.add', { text });
  for (const label of ['第一筆', '第二筆']) await add('quick.add-expense', { day: '2026-12-01', amount: '9007199254740.991', label });
  const dec = await gateway.read('quick.month');
  assert.equal(dec.month, '2026-12');
  assert.equal(dec.total, '18014398509482.282');
  assert.deepEqual(dec.days.map((d: { day: string; total: string }) => [d.day, d.total]),
    [['2026-12-31', '0.3'], ['2026-12-01', '18014398509481.982']]);
  assert.deepEqual(dec.days[0].lines, [
    { id: a.id, created_at: a.created_at, label: '咖啡', amount: '0.1', direction: 'out' },
    { id: b.id, created_at: b.created_at, label: '點心', amount: '0.2', direction: 'out' }
  ]);
  assert.equal(dec.previous, '2026-11');
  assert.equal(dec.next, null);
  for (const month of ['2026-1', '2026-00', '2026-13', '2026-12-01', '2027-01']) {
    await assert.rejects(gateway.read('quick.month', { month }), { code: 'invalid_input' });
  }
  now = Date.parse('2026-12-31T16:00:00Z');
  assert.deepEqual(await gateway.read('quick.month', {}), { bankLocked: true, month: '2027-01', total: '0', income:'0', net:'0', days: [], previous: '2026-12', next: null });
  assert.equal((await gateway.read('quick.month', { month: '2026-12' })).next, '2027-01');
  assert.equal((await gateway.read('quick.month', { month: '0000-01' })).previous, null);
});

test('dated expenses validate the calendar, label and amount; edit and undo restore the exact original quick row', async t => {
  const { gateway, store } = await harness(t, moduleEnv);
  t.mock.method(Date, 'now', () => Date.parse('2024-02-29T16:00:00Z'));
  const input = { day: '2024-03-01', label: '晚餐', amount: '1.020' };
  const submit = (name: string, fields: unknown) => gateway.submit(owner, 'quick.' + name, fields);
  const total = async () => (await gateway.read('quick.today')).totals.expense;
  const quick = await submit('add', { text: '  咖啡 NT$ 1,200 元  ' });
  const { id } = quick.result as { id: string };
  const row = () => store.db.prepare('SELECT * FROM m_finance_transactions WHERE id=?').get(id);
  const original = row();
  for (const invalid of [
    { day: '2024-03-02' }, { day: '2023-02-28' }, { day: '2023-02-29' }, { day: '2024-02-30' }, { day: '2024-2-1' },
    { label: '  ' }, { label: 'a'.repeat(61) }, { label: 'x\n' }, { amount: 1 }, { amount: '0.000' },
    { amount: '-1' }, { amount: '.1' }, { amount: '1.1234' }, { amount: '1e3' }, { amount: '9007199254740.992' }
  ]) {
    await assert.rejects(submit('add-expense', { ...input, ...invalid }), { code: 'invalid_input' });
    await assert.rejects(submit('edit-expense', { id, ...input, ...invalid }), { code: 'invalid_input' });
  }
  const todo = await submit('add', { text: '買咖啡' });
  const todoId = (todo.result as { id: string }).id;
  assert.equal((await submit('edit-expense', { id: todoId, ...input })).error, 'invalid_input');
  assert.equal((await submit('remove', { id: todoId, kind: 'expense' })).error, 'action_conflict');
  assert.equal((await gateway.read('quick.today')).todos[0].id, todoId);
  assert.equal((await submit('edit-expense', { id: randomUUID(), ...input })).error, 'not_found');
  const edge = await submit('add-expense', { ...input, day: '2023-03-01' });
  assert.equal(edge.state, 'succeeded');
  assert.equal((await gateway.undo(edge.id)).undoState, 'succeeded');
  const added = await submit('add-expense', input);
  assert.equal((added.result as { text: string }).text, '晚餐 1.020');
  assert.equal(await total(), '1201.02');
  const edit = await submit('edit-expense', { id, ...input, day: '2024-02-29', label: '咖啡豆', amount: '2.001' });
  assert.equal(edit.state, 'succeeded');
  assert.equal(row()?.created_at, original?.created_at);
  assert.equal(row()?.note, '咖啡豆 2.001');
  assert.equal(await total(), '1.02');
  assert.equal((await gateway.read('quick.month', { month: '2024-02' })).total, '2.001');
  assert.equal((await gateway.undo(edit.id)).undoState, 'succeeded');
  assert.deepEqual(row(), original);
  assert.equal(await total(), '1201.02');
  assert.equal((await gateway.undo(added.id)).undoState, 'succeeded');
  assert.equal(await total(), '1200');
});

test('stale expense and todo undo preserve subsequent changes', async t => {
  const { gateway, store } = await harness(t, moduleEnv);
  const submit = (name: string, input: unknown) => gateway.submit(owner, 'quick.' + name, input);
  const added = await submit('add', { text: '午餐 10' });
  const { id, day } = added.result as { id: string; day: string };
  const edit = await submit('edit-expense', { id, day, label: '午餐', amount: '20' });
  await submit('edit-expense', { id, day, label: '午餐', amount: '30' });
  assert.equal((await gateway.undo(edit.id)).error, 'action_conflict');
  assert.equal((await gateway.read('quick.today')).totals.expense, '30');
  const todo = await submit('add', { text: '閱讀' });
  const task = (todo.result as { id: string }).id;
  const done = await submit('set-done', { id: task, done: false });
  await submit('set-done', { id: task, done: true });
  const before = await gateway.read('quick.today');
  assert.equal((await gateway.undo(done.id)).error, 'action_conflict');
  assert.deepEqual(await gateway.read('quick.today'), before);
  const removed = await submit('remove', { id: task });
  store.db.prepare("INSERT INTO m_quick_entries VALUES (?,'todo','新','新',NULL,?,0,NULL)").run(task, day);
  assert.equal((await gateway.undo(removed.id)).error, 'action_conflict');
  assert.equal((await gateway.read('quick.today')).todos[0].text, '新');
  assert.ok(before.todos[0].done_at);
});
