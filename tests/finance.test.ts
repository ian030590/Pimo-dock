import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as X from 'xlsx';
import { z } from 'zod';
import { Gateway } from '../src/core/gateway.ts';
import { createAgent, owner } from '../src/core/agents.ts';
import { openRuntime } from '../src/core/runtime.ts';
import { openStore } from '../src/core/store.ts';
import { sha256 } from '../src/db/index.ts';
import { migrateModule } from '../src/db/module-db.ts';
import { makePreview } from '../src/finance/import.ts';
import { parseDeposits } from '../src/finance/statements.ts';
import { readStatement } from '../src/finance/workbook.ts';
import { createApp } from '../src/http/app.ts';
import { deposit, esunRows, firstRows, fubonRows, sheet } from './fixtures/deposits.ts';
import { enroll, harness, loadStepUp, workspace } from './fixtures/harness.ts';

const env = { PM_MODULES_DIR: fileURLToPath(new URL('../modules/', import.meta.url)) };
const unlocked = { ...owner, useBank: () => true };

test('bank access is session-bound and rolls only on bank use, while cash entries and scoped agents keep working', async t => {
  const h = await harness(t, env);
  let now = Date.parse('2026-03-03T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const { device, headers } = await enroll(h);
  const agent = { Authorization: 'Bearer ' + createAgent(h.store, 'reader', ['quick.today', 'finance.month']) };
  const submit = (name: string, input: unknown, auth: Record<string, string> = headers) =>
    h.call('/api/actions', 'POST', { name, input, ...(name === 'finance.import' && { idempotencyKey: 'upload' }) }, auth);
  const read = async (name: string, auth = headers) => (await h.call('/api/read/' + name, 'GET', undefined, auth)).json();
  const bytes = deposit('fubon', fubonRows);
  const p = makePreview(h.store.db, sha256(bytes), parseDeposits(readStatement(bytes)));
  const input = { token: p.token, rows: p.accounts[0].rows.map(({ ref, kind }) => ({ ref, kind })) };
  const month = { month: '2026-03' };
  await loadStepUp(h, device, headers);
  for (const name of ['finance.import', 'finance.edit', 'finance.month']) {
    const response = await submit(name, name === 'finance.import' ? input : month);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'bank_locked');
  }
  assert.equal((await read('finance.month')).code, 'bank_locked');
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM actions').get()?.n, 0);
  assert.equal((await submit('finance.import', input, agent)).status, 403);
  assert.equal((await h.call('/api/auth/bank/options', 'POST', {}, agent)).status, 403);
  const { token } = await (await h.call('/api/auth/device-token', 'POST', {}, headers)).json();
  const other = await enroll(h, token);
  const day = 86_400_000;
  assert.equal(await loadStepUp(h, device, headers, 'bank'), now + 30 * day);
  assert.ok(h.store.audit.list(Number.MAX_SAFE_INTEGER).some(row => row.transition === 'bank_unlock'));
  const receipt = await (await submit('finance.import', input)).json();
  assert.equal(receipt.state, 'succeeded');
  const id = (await read('finance.month')).days.at(-1).lines[0].id;
  assert.equal((await (await submit('finance.edit', { id, label: '銀行消費', kind: 'expense' })).json()).state, 'succeeded');
  assert.equal((await (await submit('quick.add', { text: '咖啡 20' }, other.headers)).json()).state, 'succeeded');
  const cash = await read('quick.today', other.headers);
  assert.equal(cash.bankLocked, true);
  assert.equal(cash.totals.expense, '20');
  assert.deepEqual(cash.lines.expense.map((r: { label: string }) => r.label), ['咖啡']);
  const cashMonth = await (await submit('quick.month', month, other.headers)).json();
  assert.deepEqual([cashMonth.result.bankLocked, cashMonth.result.total, cashMonth.result.income, cashMonth.result.net], [true, '20', '0', '-20']);
  assert.deepEqual(cashMonth.result.days.flatMap((d: { lines: unknown[] }) => d.lines).map((r: {label: string}) => r.label), ['咖啡']);
  assert.equal((await (await submit('quick.today', null, agent)).json()).result.totals.expense, '1254');
  assert.equal((await read('quick.today')).totals.expense, '1254');
  assert.equal((await (await submit('finance.month', month, agent)).json()).result.income, '10.25');
  now += 29 * day;
  assert.equal((await read('quick.month?month=2026-03')).income, '10.25');
  now += 29 * day;
  assert.equal((await (await submit('finance.month', month)).json()).result.total, '1354');
  now += 29 * day;
  assert.equal((await (await submit('quick.add', { text: '買牛奶' })).json()).state, 'succeeded');
  now += day;
  assert.equal((await read('quick.today')).bankLocked, true);
  assert.equal((await read('finance.month')).code, 'bank_locked');
  assert.equal((await (await submit('finance.import', input)).json()).code, 'bank_locked');
  for (const [method, suffix] of [['GET', ''], ['POST', '/undo']]) {
    assert.equal((await (await h.call('/api/actions/' + receipt.id + suffix, method, undefined, headers)).json()).code, 'bank_locked');
  }
});

test('deposit layouts reconcile in both orders, reject invalid money with coordinates and preserve repeated postings', () => {
  for (const [bank, rows] of [['fubon', fubonRows], ['first', firstRows]] as const) {
    for (const input of [rows, rows.toReversed()]) {
      const [s] = parseDeposits(readStatement(deposit(bank, input)));
      assert.deepEqual(s.failures, []);
      assert.equal(s.rows.length, rows.length);
      assert.equal(s.last4, '1234');
      assert.equal(s.from, '2026-03-01');
      assert.equal(s.to, '2026-03-31');
    }
  }
  const rows = [esunRows[0], ['2026/03/05', '12:20:00', 'ＡＴＭ跨行轉', null, ' 15', ' 500', ' 3,500']];
  for (const input of [rows, rows.toReversed()]) {
    const [s] = parseDeposits(readStatement(deposit('esun', input)));
    assert.deepEqual(s.failures, []);
    const incoming = s.rows.find(r => r.day === '2026-03-05');
    assert.equal(incoming?.direction, 'in');
    assert.equal(incoming.amount, 500000);
  }
  const repeated = parseDeposits(readStatement(deposit('first', [firstRows[0], firstRows[0]])))[0].rows;
  assert.notEqual(repeated[0].fingerprint, repeated[1].fingerprint);
  const invalid = structuredClone(fubonRows);
  invalid[0][3] = '1,2 sensitive';
  assert.throws(() => parseDeposits(readStatement(deposit('fubon', invalid))), e =>
    e instanceof Error && /第 8 列、D 欄/.test(e.message) && !e.message.includes('sensitive'));
});

test('commits deduplicate overlaps, pair own-account legs, exclude top-ups, and undo only the batch', async t => {
  const h = await harness(t, env);
  const preview = (bytes: Buffer) => makePreview(h.store.db, sha256(bytes), parseDeposits(readStatement(bytes)));
  const confirm = (p: ReturnType<typeof preview>) => h.gateway.submit(unlocked, 'finance.import', {
    token: p.token, rows: p.accounts.flatMap(s => s.rows.map(({ ref, kind }) => ({ ref, kind })))
  });
  const month = () => h.gateway.read('finance.month', { month: '2026-03' }, unlocked);
  const bytes = deposit('fubon', fubonRows);
  const one = preview(bytes);
  assert.deepEqual([one.accounts[0].incoming, one.accounts[0].outgoing], ['10.25', '1334']);
  assert.equal((await confirm(one)).state, 'succeeded');
  assert.equal((await confirm(one)).error, 'action_conflict');
  const again = preview(bytes);
  assert.equal(again.accounts[0].sameFile, true);
  assert.equal(again.accounts[0].duplicates, 3);
  assert.deepEqual((await confirm(again)).result, { inserted: 0 });
  const extra = preview(deposit('fubon', [fubonRows[2], ['2026/03/06', '2026/03/06 06:01:00', '利息', null, '0.01', '1,910.26', '']]));
  assert.deepEqual([extra.accounts[0].added, extra.accounts[0].duplicates], [1, 1]);
  assert.equal((await confirm(extra)).state, 'succeeded');
  const two = preview(deposit('first', firstRows));
  assert.deepEqual(two.accounts[0].rows.map(r => r.kind), ['transfer', 'income']);
  const commit = await confirm(two);
  assert.equal(commit.state, 'succeeded');
  const receipt = await month();
  assert.deepEqual([receipt.income, receipt.total, receipt.net], ['110.26', '100', '10.26']);
  const transfers = h.store.db.prepare("SELECT id,transfer_id,label FROM m_finance_transactions WHERE kind='transfer'").all();
  const privateNote = String(h.store.db.prepare("SELECT note FROM m_finance_transactions WHERE account_id='first:1234' AND transfer_id IS NOT NULL").get()?.note);
  assert.match(privateNote, /合成姓名私人留言/);
  assert.doesNotMatch(privateNote, /98765432101/);
  assert.equal(transfers.length, 2);
  assert.ok(transfers[0].transfer_id && transfers[0].transfer_id === transfers[1].transfer_id);
  const id = transfers[0].id;
  const edit = await h.gateway.submit(unlocked, 'finance.edit', { id, label: '更正項目', kind: 'expense' });
  assert.equal(edit.state, 'succeeded');
  assert.equal(h.store.db.prepare('SELECT count(*) n FROM m_finance_transactions WHERE transfer_id IS NOT NULL').get()?.n, 0);
  assert.equal((await h.gateway.undo(edit.id, unlocked)).undoState, 'succeeded');
  await assert.rejects(h.gateway.submit(unlocked, 'finance.edit', { id, label: '更正', kind: 'expense', amount: '1' }));
  assert.equal((await h.gateway.undo(commit.id, unlocked)).undoState, 'succeeded');
  assert.deepEqual([(await month()).income, (await month()).total], ['10.26', '1334']);
  const bad = structuredClone(firstRows);
  bad[1][4] = 2345;
  const mismatch = preview(deposit('first', bad));
  assert.deepEqual(mismatch.accounts[0].failures, [6]);
  assert.equal((await confirm(mismatch)).error, 'invalid_input');
  assert.equal(h.store.db.prepare("SELECT count(*) n FROM m_finance_transactions WHERE account_id LIKE 'first:%'").get()?.n, 0);
});

test('imported cash movements are unpaired transfers and only cash spending counts in the month', async t => {
  const h = await harness(t, env);
  t.mock.method(Date, 'now', () => Date.parse('2026-03-10T00:00:00Z'));
  const bytes = deposit('fubon', [
    ['2026/03/03', '2026/03/03 08:45:00', 'ATM', 1000, null, 2000, '跨行提款'],
    ['2026/03/04', '2026/03/04 08:45:00', 'ＡＴＭ存款', null, 200, 2200, '']
  ]);
  const p = makePreview(h.store.db, sha256(bytes), parseDeposits(readStatement(bytes)));
  const rows = p.accounts[0].rows;
  assert.deepEqual(rows.map(r => [r.kind, r.partnerAccount]), [['transfer', '現金'], ['transfer', '現金']]);
  const commit = await h.gateway.submit(unlocked, 'finance.import', { token: p.token, rows: rows.map(({ ref, kind }) => ({ ref, kind })) });
  assert.deepEqual(commit.result, { inserted: 2 });
  const imported = h.store.db.prepare('SELECT kind, pairable, transfer_id, prior_kind FROM m_finance_transactions').all();
  assert.deepEqual(imported.map(Object.values), Array(2).fill(['transfer', 0, null, null]));
  assert.equal((await h.gateway.submit(owner, 'quick.add', { text: '現金花費80' })).state, 'succeeded');
  const month = await h.gateway.read('finance.month', { month: '2026-03' }, unlocked);
  assert.deepEqual([month.total, month.income, month.net], ['80', '0', '-80']);
  assert.deepEqual(month.days.map((day: { total: string; income: string; lines: { amount: string; direction: string }[] }) =>
    [day.total, day.income, day.lines[0].amount, day.lines[0].direction]), [
    ['80', '0', '80', 'out'], ['0', '0', '200', 'in'], ['0', '0', '1000', 'out']
  ]);
});

test('a workbook can pair two different accounts in the same preview', async t => {
  const h = await harness(t, env);
  const wb = X.utils.book_new();
  X.utils.book_append_sheet(wb, sheet('fubon', fubonRows), 'A');
  X.utils.book_append_sheet(wb, sheet('first', firstRows), 'B');
  const bytes = X.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const p = makePreview(h.store.db, sha256(bytes), parseDeposits(readStatement(bytes)));
  assert.equal(p.accounts.length, 2);
  assert.equal(p.accounts.filter(s => s.rows.some(r => r.kind === 'transfer')).length, 2);
  const result = await h.gateway.submit(unlocked, 'finance.import', { token: p.token, rows: p.accounts.flatMap(s => s.rows.map(({ ref, kind }) => ({ ref, kind }))) });
  assert.equal(result.state, 'succeeded');
  assert.equal(h.store.db.prepare("SELECT count(DISTINCT transfer_id) n FROM m_finance_transactions").get()?.n, 1);
  assert.equal((await h.gateway.undo(result.id, unlocked)).undoState, 'succeeded');
  assert.equal(h.store.db.prepare('SELECT count(*) n FROM m_finance_transactions').get()?.n, 0);
});

test('overlapping imports can recover rows after undo, and expired previews cannot write', async t => {
  const h = await harness(t, env);
  const preview = (bytes: Buffer) => makePreview(h.store.db, sha256(bytes), parseDeposits(readStatement(bytes)));
  const confirm = (p: ReturnType<typeof preview>) => h.gateway.submit(unlocked, 'finance.import', {
    token: p.token, rows: p.accounts.flatMap(a => a.rows.map(({ ref, kind }) => ({ ref, kind })))
  });
  const subset = await confirm(preview(deposit('fubon', fubonRows.slice(0, 2))));
  const all = deposit('fubon', fubonRows);
  assert.deepEqual((await confirm(preview(all))).result, { inserted: 1 });
  await h.gateway.undo(subset.id, unlocked);
  const replacement = preview(all);
  assert.ok(replacement.accounts[0].sameFile);
  assert.equal(replacement.accounts[0].added, 2);
  assert.deepEqual((await confirm(replacement)).result, { inserted: 2 });
  const expired = preview(deposit('first', firstRows));
  t.mock.method(Date, 'now', () => expired.expires + 1);
  assert.equal((await confirm(expired)).error, 'action_conflict');
  assert.equal(h.store.db.prepare('SELECT count(*) n FROM m_finance_transactions').get()?.n, 3);
});

test('turning off finance leaves todos available and cannot create a second cash ledger', async t => {
  const h = await harness(t, env);
  const cash = await h.gateway.submit(owner, 'quick.add', { text: '咖啡 80' });
  await h.gateway.submit(owner, 'system.module.disable', { id: 'finance' });
  assert.equal((await h.gateway.submit(owner, 'quick.add', { text: '買牛奶' })).state, 'succeeded');
  assert.equal((await h.gateway.submit(owner, 'quick.add', { text: '茶 20' })).error, 'action_disabled');
  assert.equal((await h.gateway.read('quick.today')).totals.expense, null);
  await h.gateway.submit(owner, 'system.module.enable', { id: 'finance' });
  assert.equal((await h.gateway.read('quick.today')).totals.expense, '80');
  assert.equal((await h.gateway.undo(cash.id)).undoState, 'succeeded');
});

test('finance upgrade reclassifies only unpaired imported cash movements', async t => {
  const { config } = workspace(t, env);
  const old = openStore(config);
  const name = '0001_init.sql';
  migrateModule(old.path, 'finance', [{ name, source: readFileSync(new URL('../modules/finance/migrations/' + name, import.meta.url), 'utf8') }]);
  old.db.exec("INSERT INTO m_finance_accounts VALUES ('bank','fubon','1234','富邦',0); INSERT INTO m_finance_imports VALUES ('batch','bank','sha','2026-03-01','2026-03-31',5,0)");
  const insert = old.db.prepare(`INSERT INTO m_finance_transactions
    (id,account_id,import_id,day,direction,amount_milli,label,note,kind,fingerprint,transfer_id,pairable,created_at)
    VALUES (?,?,?,'2026-03-01',?,1000,?,?,?,?,?,1,0)`);
  insert.run('1', 'bank', 'batch', 'out', 'ATM', '提款', 'expense', '1', null);
  insert.run('2', 'bank', 'batch', 'in', 'ＡＴＭ', '存款', 'income', '2', null);
  insert.run('3', 'bank', 'batch', 'out', 'ATM轉出', '', 'expense', '3', null);
  insert.run('4', 'bank', 'batch', 'in', '提款', '', 'income', '4', null);
  insert.run('5', 'bank', 'batch', 'out', '提款', '', 'transfer', '5', 'pair');
  insert.run('6', 'cash', null, 'out', '提款', '', 'expense', '6', null);
  old.db.close();
  const rt = await openRuntime(config);
  try {
    const rows = rt.store.db.prepare('SELECT kind, pairable FROM m_finance_transactions ORDER BY id').all();
    assert.deepEqual(rows.map(Object.values), [
      ['transfer', 0], ['transfer', 0], ['expense', 1], ['income', 1], ['transfer', 1], ['expense', 1]
    ]);
  } finally { rt.store.db.close(); }
});

test('upgrading a populated old quick schema preserves every cash expense and exact totals on restart', async t => {
  const w = workspace(t, env);
  const old = openStore(w.config);
  const file = '0001_init.sql';
  migrateModule(old.path, 'quick', [{ name: file, source: readFileSync(new URL('../modules/quick/migrations/' + file, import.meta.url), 'utf8') }]);
  const rows = [[randomUUID(), '茶 0.010', '茶', 10, '2026-03-03', 100], [randomUUID(), '飯 1.999', '飯', 1999, '2026-03-05', 101]] as const;
  const insert = old.db.prepare("INSERT INTO m_quick_entries VALUES(?,'expense',?,?,?,?,?,NULL)");
  insert.run(...rows[0]);
  const legacy = new Gateway(old, 8000);
  legacy.register('quick.add', {
    risk:'reversible', schema:z.object({text:z.string()}), describe:()=>'新增快速記錄',
    run: () => { insert.run(...rows[1]); return {undo:rows[1][0]}; },
    undo: id => { old.db.prepare('DELETE FROM m_quick_entries WHERE id=?').run(String(id)); }
  }, 'reversible', () => true, '1.0.0');
  const added = await legacy.submit(owner,'quick.add',{text:rows[1][1]});
  assert.equal(added.state,'succeeded');
  old.db.close();
  for (let i = 0; i < 2; i++) {
    const rt = await openRuntime(w.config);
    try {
      createApp(rt);
      assert.equal(rt.store.db.prepare('SELECT count(*) n FROM m_quick_entries').get()?.n, 0);
      assert.deepEqual(rt.store.db.prepare("SELECT id,note,label,amount_milli,day,created_at FROM m_finance_transactions WHERE account_id='cash' ORDER BY created_at").all().map(Object.values), rows);
      assert.equal((await rt.gateway.read('finance.month', { month: '2026-03' }, unlocked)).total, '2.009');
      if (i === 1) {
        assert.equal((await rt.gateway.undo(added.id)).undoState,'succeeded');
        assert.equal((await rt.gateway.read('finance.month', {month:'2026-03'}, unlocked)).total,'0.01');
      }
    } finally { rt.store.db.close(); }
  }
});
