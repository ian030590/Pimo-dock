import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../core/errors.ts';
import type { Context as ModuleContext } from '../core/modules.ts';
import type { Runtime } from '../core/runtime.ts';
import { transaction } from '../db/index.ts';
import { decimal } from './statements.ts';
import { atomic } from './import.ts';
type Context = ModuleContext & { ledger?: boolean; cashUnavailable?: boolean; bankLocked?: boolean };

// The host owns the atomic handover. Modules receive action results, never a cross-module connection.
const bindings = new Map<string, WeakRef<Runtime>>();
const cleanup = new FinalizationRegistry<string>(key => bindings.delete(key));
export function bindCashLedger(runtime: Runtime) {
  if (!runtime.gateway.has('quick.add') || !runtime.gateway.has('finance.import')) return;
  const db = runtime.store.db;
  const key = transaction(db, () => {
    const existing = db.prepare('SELECT binding FROM m_quick_finance_link WHERE id=1').get();
    if (!existing) db.exec(`INSERT INTO m_finance_transactions
      (id,account_id,day,direction,amount_milli,label,note,kind,fingerprint,created_at)
      SELECT id,'cash',day,'out',amount_milli,label,text,'expense',id,created_at FROM m_quick_entries WHERE kind='expense';
      DELETE FROM m_quick_entries WHERE kind='expense'`);
    const binding = randomUUID();
    db.prepare('INSERT OR REPLACE INTO m_quick_finance_link VALUES(1,?)').run(binding);
    return binding;
  });
  bindings.set(key, new WeakRef(runtime));
  cleanup.register(runtime, key);
}

function ledgerContext(ctx: ModuleContext): Context {
  const binding = ctx.db.prepare('SELECT binding FROM m_quick_finance_link').get();
  if (!binding) return ctx;
  const rt = bindings.get(String(binding.binding))?.deref();
  if (!rt || !rt.modules.enabled('finance')) return { ...ctx, cashUnavailable: true };
  return { db: rt.store.db, ledger: true };
}

const kind = z.enum(['todo', 'expense', 'food']);
type Kind = z.infer<typeof kind>;
const id = z.uuid();
const add = z.strictObject({ text: z.string().regex(/^[\P{Cc}\r\n]*$/u).trim().min(1).max(180), kind: kind.optional() });
type Entry = {
  id: string; kind: Kind; text: string; label: string; amount_milli: number | null;
  day: string; created_at: number; done_at: number | null
};
const taipei = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' });
const currentMonth = () => taipei.format(Date.now()).slice(0, 7);
export const monthInput = z.strictObject({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .refine(value => value <= currentMonth()).default(currentMonth)
});

function thousandths(amount: string) {
  const [whole, fraction = ''] = amount.split('.');
  const digits = (whole + fraction.padEnd(3, '0')).replace(/^0+/, '');
  if (!digits || digits.length > 16) return null;
  const milli = Number(digits);
  return Number.isSafeInteger(milli) ? milli : null;
}

const expense = z.strictObject({
  day: z.iso.date().refine(day => {
    const now = Date.now();
    return day <= taipei.format(now) && day >= taipei.format(now - 366 * 86_400_000);
  }),
  label: z.string().regex(/^\P{Cc}*$/u).trim().min(1).max(60),
  amount: z.string().regex(/^\d+(?:\.\d{1,3})?$/).refine(value => thousandths(value) !== null)
});
const editExpense = expense.extend({ id });

export function parseEntry(text: string): Pick<Entry, 'kind' | 'label' | 'amount_milli'> {
  const todo = { kind: 'todo' as const, label: text, amount_milli: null };
  const normalized = text.normalize('NFKC').trim();
  const match = /(?:(?:NT)?\$\s*)?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,3})?)\s*(kcal|大卡|卡|元|塊)?$/i.exec(normalized);
  if (!match) return todo;
  const prefix = normalized.slice(0, match.index);
  const label = prefix.trim();
  if (!label || /(?:\d|\d[eE/])$/.test(prefix) || /[.$,+−-]$/.test(label)) return todo;
  if (!match[2] && /^(?:運動|跑步|晨跑|走路)$/.test(label)) return todo;
  const milli = thousandths(match[1].replaceAll(',', ''));
  if (milli === null) return todo;
  const unit = match[2]?.toLowerCase();
  const entryKind = ['kcal', '大卡', '卡'].includes(unit) ? 'food' : 'expense';
  return { kind: entryKind, label, amount_milli: milli };
}

function classify(text: string, requested?: Kind) {
  const parsed = parseEntry(text);
  if (requested === 'todo') return { ...parsed, kind: requested, label: text };
  if (requested && parsed.amount_milli === null) throw new AppError('invalid_input');
  return { ...parsed, kind: requested ?? parsed.kind };
}

const cashColumns = "id,kind,note AS text,label,amount_milli,day,created_at,NULL AS done_at";
function insert({ db, ledger, cashUnavailable }: Context, row: Entry) {
  if (cashUnavailable && row.kind === 'expense') throw new AppError('action_disabled');
  if (ledger && row.kind === 'expense') db.prepare(`INSERT INTO m_finance_transactions
    (id,account_id,day,direction,amount_milli,label,note,kind,fingerprint,created_at)
    VALUES (?,'cash',?,'out',?,?,?,'expense',?,?)`).run(row.id, row.day, row.amount_milli, row.label, row.text, row.id, row.created_at);
  else db.prepare('INSERT INTO m_quick_entries (id,kind,text,label,amount_milli,day,created_at,done_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(row.id, row.kind, row.text, row.label, row.amount_milli, row.day, row.created_at, row.done_at);
  return { result: row, undo: row };
}

function deleteAdded(id: string, { db, ledger, cashUnavailable }: Context) {
  const deleted = db.prepare('DELETE FROM m_quick_entries WHERE id=?').run(id);
  if (!deleted.changes && cashUnavailable) throw new AppError('action_disabled');
  if (ledger) db.prepare("DELETE FROM m_finance_transactions WHERE id=? AND account_id='cash'").run(id);
}

function findEntry({ db, ledger, cashUnavailable }: Context, id: string) {
  const row = (db.prepare('SELECT * FROM m_quick_entries WHERE id=?').get(id) ??
    (ledger ? db.prepare(`SELECT ${cashColumns} FROM m_finance_transactions WHERE id=? AND account_id='cash'`).get(id) : undefined)) as Entry | undefined;
  if (!row && cashUnavailable) throw new AppError('action_disabled');
  return row;
}
function checkAfter(ctx: Context, after: Entry) {
  const current = findEntry(ctx, after.id);
  if (!current || (Object.keys(after) as (keyof Entry)[]).some(key => current[key] !== after[key])) {
    throw new AppError('action_conflict');
  }
}

function undoAdd(value: string | Entry, ctx: Context) {
  if (typeof value === 'string') return deleteAdded(value, ctx);
  checkAfter(ctx, value);
  deleteAdded(value.id, ctx);
}

type EditUndo = Entry | { before: Entry; after: Entry };
function beforeEdit(value: EditUndo, ctx: Context) {
  if (!('after' in value)) return value;
  checkAfter(ctx, value.after);
  return value.before;
}

function updateEntry(ctx: Context, row: Entry) {
  const { db, ledger } = ctx;
  if (ctx.cashUnavailable && row.kind === 'expense') throw new AppError('action_disabled');
  if (ledger) {
    const current = findEntry(ctx, row.id);
    if (!current) return;
    if ((current.kind === 'expense') !== (row.kind === 'expense')) {
      deleteAdded(row.id, ctx);
      insert(ctx, row);
      return;
    }
    if (row.kind === 'expense') {
      db.prepare("UPDATE m_finance_transactions SET day=?,label=?,amount_milli=?,note=? WHERE id=? AND account_id='cash'")
        .run(row.day, row.label, row.amount_milli, row.text, row.id);
      return;
    }
  }
  db.prepare('UPDATE m_quick_entries SET kind=?, text=?, label=?, amount_milli=?, day=?, done_at=? WHERE id=?')
    .run(row.kind, row.text, row.label, row.amount_milli, row.day, row.done_at, row.id);
}

function edit(ctx: Context, id: string, update: (row: Entry) => Entry) {
  const previous = findEntry(ctx, id);
  if (!previous) throw new AppError('not_found');
  const result = update(previous);
  updateEntry(ctx, result);
  return { result, undo: { before: previous, after: result } };
}

function adjacentMonth(month: string, offset: number) {
  const date = new Date(month + '-01T00:00:00Z');
  date.setUTCMonth(date.getUTCMonth() + offset);
  return date.getUTCFullYear() < 0 ? null : date.toISOString().slice(0, 7);
}

export function monthReceipt(month: string, { db, ledger, cashUnavailable, bankLocked }: Context) {
  if (cashUnavailable) throw new AppError('action_disabled');
  const source = ledger ? `SELECT t.id, day, label, amount_milli, t.created_at, kind, direction, time,
    CASE WHEN a.bank <> 'cash' THEN a.name END AS account FROM m_finance_transactions t
    JOIN m_finance_accounts a ON a.id=t.account_id WHERE day BETWEEN ? AND ? ${bankLocked ? "AND t.account_id='cash'" : ''}
    ORDER BY day DESC, time, t.created_at,t.rowid` :
    `SELECT id,day,label,amount_milli,created_at,kind,'out' AS direction,NULL AS time,NULL AS account FROM m_quick_entries
    WHERE kind='expense' AND day BETWEEN ? AND ? ORDER BY day DESC,created_at,rowid`;
  const rows = db.prepare(source).all(month + '-01', month + '-31');
  type Line = { id: string; label: string; amount: string; direction: string; created_at: number; kind?: string; account?: string; time?: string };
  const groups = new Map<string, { sum: bigint; income: bigint; lines: Line[] }>();
  let total = 0n, income = 0n;
  for (const row of rows) {
    const day = String(row.day);
    let group = groups.get(day);
    if (!group) {
      group = { sum: 0n, income: 0n, lines: [] };
      groups.set(day, group);
    }
    const amount = BigInt(Number(row.amount_milli));
    group.lines.push({
      id: String(row.id), label: String(row.label), amount: decimal(amount), direction: String(row.direction), created_at: Number(row.created_at),
      ...(row.account ? { account: String(row.account), kind: String(row.kind), time: String(row.time) } : {})
    });
    if (row.kind === 'expense') { group.sum += amount; total += amount; }
    if (row.kind === 'income') { group.income += amount; income += amount; }
  }
  return {
    ...(bankLocked && { bankLocked }),
    month, total: decimal(total), income: decimal(income), net: decimal(income - total),
    days: Array.from(groups, ([day, group]) => ({ day, total: decimal(group.sum), income: decimal(group.income), lines: group.lines })),
    previous: adjacentMonth(month, -1), next: month === currentMonth() ? null : adjacentMonth(month, 1)
  };
}

function expenseValues({ day, label, amount }: z.infer<typeof expense>) {
  return { day, label, text: label + ' ' + amount, amount_milli: thousandths(amount)! };
}

function today({ db, ledger, cashUnavailable, bankLocked }: Context) {
  const day = taipei.format(Date.now());
  const start = Date.parse(day + 'T00:00:00+08:00');
  const entries = db.prepare(`SELECT * FROM m_quick_entries WHERE rowid IN (
    SELECT rowid FROM m_quick_entries WHERE kind='todo' AND done_at IS NULL
    UNION ALL SELECT rowid FROM m_quick_entries WHERE kind='todo' AND done_at >= ? AND done_at < ?
    UNION ALL SELECT rowid FROM m_quick_entries INDEXED BY m_quick_day WHERE day=? AND kind IN ('food','expense'))
    ORDER BY done_at IS NOT NULL, created_at, rowid`).all(start, start + 86_400_000, day) as Entry[];
  if (ledger) for (const row of db.prepare(`SELECT id,kind,account_id,CASE WHEN account_id='cash' THEN note ELSE label END AS text,
    label,amount_milli,day,created_at,NULL AS done_at FROM m_finance_transactions
    WHERE kind='expense' AND day=? ${bankLocked ? "AND account_id='cash'" : ''} ORDER BY created_at,rowid`).all(day)) {
    const { account_id, ...entry } = row;
    entries.push(Object.assign(entry, account_id === 'cash' ? {} : { bank: true }) as Entry);
  }
  const todos: Entry[] = [];
  const lines: Record<Exclude<Kind, 'todo'>, Entry[]> = { expense: [], food: [] };
  const sums = { expense: 0n, food: 0n };
  for (const entry of entries) {
    if (entry.kind === 'todo') todos.push(entry);
    else {
      lines[entry.kind].push(entry);
      sums[entry.kind] += BigInt(entry.amount_milli!);
    }
  }
  return { ...(bankLocked && { bankLocked }), todos, lines,
    totals: { expense: cashUnavailable ? null : decimal(sums.expense), food: decimal(sums.food) } };
}

const definitions = {
  'quick.add': {
    risk: 'reversible', schema: add, describe: () => '新增快速記錄',
    run(input: z.infer<typeof add>, ctx: Context) {
      const now = Date.now();
      const pieces = input.text.split(/[、；;\r\n]|[,，](?!\s*[\d０-９])/u).map(text => text.trim()).filter(Boolean);
      if (!pieces.length) throw new AppError('invalid_input');
      const entries = pieces.map(text => insert(ctx, {
        ...classify(text, input.kind), id: randomUUID(), text,
        day: taipei.format(now), created_at: now, done_at: null
      }));
      if (entries.length === 1) return entries[0];
      return { result: entries.map(entry => entry.result), undo: entries.map(entry => entry.undo) };
    },
    undo(ids: Entry | string | (Entry | string)[], ctx: Context) {
      for (const id of Array.isArray(ids) ? ids : [ids]) undoAdd(id, ctx);
    }
  },
  'quick.add-expense': {
    risk: 'reversible', schema: expense, describe: () => '新增花費',
    run(input: z.infer<typeof expense>, ctx: Context) {
      return insert(ctx, { ...expenseValues(input), id: randomUUID(), kind: 'expense', created_at: Date.now(), done_at: null });
    },
    undo: undoAdd
  },
  'quick.edit-expense': {
    risk: 'reversible', schema: editExpense, describe: () => '修改花費',
    run(input: z.infer<typeof editExpense>, ctx: Context) {
      return edit(ctx, input.id, row => {
        if (row.kind !== 'expense') throw new AppError('invalid_input');
        return { ...row, ...expenseValues(input) };
      });
    },
    undo(value: EditUndo, ctx: Context) { updateEntry(ctx, beforeEdit(value, ctx)); }
  },
  'quick.month': {
    risk: 'read', schema: monthInput, describe: () => '查看每月花費',
    run({ month }: z.infer<typeof monthInput>, ctx: Context) { return { result: monthReceipt(month, ctx) }; }
  },
  'quick.reclassify': {
    risk: 'reversible', schema: z.strictObject({ id, kind }), describe: () => '更正記錄分類',
    run(input: { id: string; kind: Kind }, ctx: Context) {
      return edit(ctx, input.id, row => {
        if (input.kind !== 'todo' && row.amount_milli === null) throw new AppError('invalid_input');
        const label = input.kind === 'todo' ? row.text : parseEntry(row.text).label;
        return { ...row, kind: input.kind, label, done_at: input.kind === 'todo' ? row.done_at : null };
      });
    },
    undo(value: EditUndo, ctx: Context) {
      const row = beforeEdit(value, ctx);
      const current = findEntry(ctx, row.id);
      if (current) updateEntry(ctx, { ...current, kind: row.kind, label: row.label, done_at: row.done_at });
    }
  },
  'quick.set-done': {
    risk: 'reversible', schema: z.strictObject({ id, done: z.boolean() }),
    describe: ({ done }: { done: boolean }) => done ? '完成待辦' : '改為未完成',
    run(input: { id: string; done: boolean }, ctx: Context) {
      return edit(ctx, input.id, row => {
        if (row.kind !== 'todo') throw new AppError('invalid_input');
        return { ...row, done_at: input.done ? row.done_at ?? Date.now() : null };
      });
    },
    undo(value: EditUndo, ctx: Context) {
      const row = beforeEdit(value, ctx);
      ctx.db.prepare("UPDATE m_quick_entries SET done_at=? WHERE id=? AND kind='todo'").run(row.done_at, row.id);
    }
  },
  'quick.remove': {
    risk: 'reversible', schema: z.strictObject({ id, kind: kind.optional() }), describe: () => '刪除快速記錄',
    run({ id, kind }: { id: string; kind?: Kind }, ctx: Context) {
      const row = findEntry(ctx, id);
      if (!row || (kind && row.kind !== kind)) throw new AppError(kind ? 'action_conflict' : 'not_found');
      deleteAdded(id, ctx);
      return { undo: row };
    },
    undo(row: Entry, ctx: Context) {
      if (ctx.db.prepare('SELECT 1 FROM m_quick_entries WHERE id=?').get(row.id) ||
        (ctx.ledger && ctx.db.prepare('SELECT 1 FROM m_finance_transactions WHERE id=?').get(row.id))) throw new AppError('action_conflict');
      insert(ctx, row);
    }
  },
  'quick.today': {
    risk: 'read', schema: z.union([z.null(), z.strictObject({})]), describe: () => '查看今天的記錄',
    run(_input: unknown, ctx: Context) { return { result: today(ctx) }; }
  }
};

export const actions = Object.fromEntries(Object.entries(definitions).map(([name, action]) => [name, {
  ...action,
  run(input: never, ctx: ModuleContext) {
    const target = ledgerContext(ctx);
    if (target.ledger && action.risk === 'read') target.bankLocked = !ctx.useBank?.();
    const run = () => action.run(input, target);
    return action.risk === 'read' ? run() : atomic(target.db, run);
  },
  ...('undo' in action && {
    undo(value: never, ctx: ModuleContext) {
      const target = ledgerContext(ctx);
      atomic(target.db, () => action.undo(value, target));
    }
  })
}]));
