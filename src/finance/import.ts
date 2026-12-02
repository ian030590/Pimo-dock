import { transaction } from '../db/index.ts';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../core/errors.ts';
import type { ModuleDb } from '../db/module-db.ts';
import { bankNames, decimal, kinds, LayoutError } from './statements.ts';
import type { AccountSheet, BankRow, Kind } from './statements.ts';

type NewRow = BankRow & { account: string; id: string; baseKind: Kind; pairable: boolean; partner?: string; partnerAccount?: string };
type Preview = { instance: string; sha: string; sheets: AccountSheet[]; fresh: NewRow[]; expires: number };
const previews = new Map<string, Preview>();
const conflict = () => new AppError('action_conflict');
const instance = (db: ModuleDb) => String(db.prepare('SELECT nonce FROM m_finance_instance WHERE id=1').get()?.nonce);
const isDuplicate = (db: ModuleDb, account: string, fingerprint: string) =>
  !!db.prepare('SELECT 1 FROM m_finance_transactions WHERE account_id=? AND fingerprint=?').get(account, fingerprint);
export function makePreview(db: ModuleDb, sha: string, sheets: AccountSheet[]) {
  const fresh = sheets.flatMap(s => s.rows.filter(r => !isDuplicate(db, s.account, r.fingerprint)).map((r): NewRow => {
    const memo = (r.label + r.note).normalize('NFKC');
    const cash = r.direction === 'out' ? /提款|跨提|提現|領現|無卡提/.test(memo) : /現金存|存現|ATM存|無卡存/i.test(memo);
    const row = { ...r, account: s.account, id: randomUUID() };
    if (cash) return { ...row, baseKind: 'transfer', pairable: false, partnerAccount: '現金' };
    return { ...row, baseKind: r.direction === 'out' ? 'expense' : 'income',
      pairable: r.direction === 'in' || !/信用卡|卡款|卡費|儲值/.test(memo) };
  }));
  const suggested = new Map<string, string>(), mentions = new Map<string, number>();
  const pending = new Map(fresh.map(r => [r.id, r]));
  const matches = db.prepare("SELECT id FROM m_finance_transactions WHERE account_id<>? AND pairable=1 AND transfer_id IS NULL AND kind<>'transfer' AND amount_milli=? AND direction<>? AND day BETWEEN date(?,'-3 days') AND date(?,'+3 days') LIMIT 2");
  for (const r of fresh) {
    if (!r.pairable) continue;
    const local = fresh.filter(other => other.account !== r.account && other.pairable && other.direction !== r.direction &&
      other.amount === r.amount && Math.abs(Date.parse(other.day) - Date.parse(r.day)) <= 3 * 86400000);
    const candidates = [...matches.all(r.account, r.amount, r.direction, r.day, r.day).map(x => String(x.id)), ...local.map(x => x.id)];
    for (const id of candidates) mentions.set(id, (mentions.get(id) ?? 0) + 1);
    if (candidates.length === 1) suggested.set(r.id, candidates[0]);
  }
  for (const r of fresh) {
    const id = suggested.get(r.id);
    if (!id || mentions.get(id) !== 1 || (pending.has(id) && suggested.get(id) !== r.id)) continue;
    r.partner = id;
    const other = sheets.find(s => s.account === pending.get(id)?.account);
    r.partnerAccount = other ? bankNames[other.bank] + '‧' + other.last4 :
      String(db.prepare('SELECT a.name FROM m_finance_transactions t JOIN m_finance_accounts a ON a.id=t.account_id WHERE t.id=?').get(id)!.name);
  }
  if (previews.size >= 12) throw new LayoutError('尚有多份預覽等待確認，請稍後再試。');
  const token = randomUUID(), expires = Date.now() + 900_000;
  previews.set(token, { instance: instance(db), sha, sheets, fresh, expires });
  setTimeout(() => previews.delete(token), 900_000).unref();
  return {
    token, expires, accounts: sheets.map(s => {
      const rows = fresh.filter(r => r.account === s.account);
      const total = (side: string) => decimal(s.rows.reduce((n, r) => n + (r.direction === side ? BigInt(r.amount) : 0n), 0n));
      return {
        bank: s.bank, account: bankNames[s.bank] + '‧' + s.last4, from: s.from, to: s.to,
        sameFile: !!db.prepare('SELECT 1 FROM m_finance_imports WHERE account_id=? AND file_sha256=?').get(s.account, sha),
        added: rows.length, duplicates: s.rows.length - rows.length, incoming: total('in'), outgoing: total('out'),
        failures: s.failures, rows: rows.map(r => ({
          ref: r.ref, day: r.day, time: r.time, label: r.label, starred: r.starred,
          amount: decimal(BigInt(r.amount)), direction: r.direction, kind: r.partner ? 'transfer' : r.baseKind, partnerAccount: r.partnerAccount
        }))
      };
    })
  };
}
export const importInput = z.strictObject({
  token: z.uuid(), rows: z.array(z.strictObject({
    ref: z.string().regex(/^\d{1,2}-\d{1,5}$/), kind: kinds
  })).max(2000)
});

export { transaction as atomic };

export { csv } from '../core/csv.ts';

type ImportRow = { id: string; label: string; pairable: number; baseKind: Kind };
const importRow = "SELECT id,label,pairable,CASE WHEN transfer_id IS NULL THEN kind ELSE prior_kind END AS baseKind FROM m_finance_transactions WHERE id=?";

export function commitImport(db: ModuleDb, input: z.infer<typeof importInput>) {
  const p = previews.get(input.token);
  if (!p || p.instance !== instance(db) || p.expires <= Date.now()) throw conflict();
  previews.delete(input.token);
  const choices = new Map(input.rows.map(r => [r.ref, r.kind]));
  if (p.sheets.some(s => s.failures.length) || choices.size !== p.fresh.length ||
    input.rows.length !== choices.size || p.fresh.some(r => !choices.has(r.ref))) throw new AppError('invalid_input');
  return transaction(db, () => {
    const batches: string[] = [], inserted = new Map<string, NewRow>();
    for (const s of p.sheets) {
      const newRows = p.fresh.filter(r => r.account === s.account);
      const seen = new Set(newRows.map(r => r.fingerprint));
      if (s.rows.some(r => !seen.has(r.fingerprint) && !isDuplicate(db, s.account, r.fingerprint))) throw conflict();
      const remaining = newRows.filter(r => !isDuplicate(db, s.account, r.fingerprint));
      if (!remaining.length) continue;
      const batch = randomUUID(), now = Date.now();
      db.prepare('INSERT OR IGNORE INTO m_finance_accounts VALUES(?,?,?,?,?)').run(s.account, s.bank, s.last4, bankNames[s.bank] + '‧' + s.last4, now);
      db.prepare('INSERT INTO m_finance_imports VALUES(?,?,?,?,?,?,?)').run(batch, s.account, p.sha, s.from, s.to, s.rows.length, now);
      batches.push(batch);
      for (const r of remaining) {
        const kind = choices.get(r.ref)!;
        db.prepare('INSERT INTO m_finance_transactions (id,account_id,import_id,day,time,direction,amount_milli,balance_milli,label,note,kind,fingerprint,pairable,starred,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(r.id, r.account, batch, r.day, r.time, r.direction, r.amount, r.balance, r.label, r.note, kind, r.fingerprint,
            Number(r.pairable && (!r.partner || kind === 'transfer')), +r.starred, now);
        inserted.set(r.id, r);
      }
    }
    const paired = new Set<string>();
    for (const r of inserted.values()) {
      if (choices.get(r.ref) !== 'transfer' || !r.partner || paired.has(r.id)) continue;
      const other = p.fresh.find(x => x.id === r.partner);
      if (other && choices.get(other.ref) !== 'transfer') continue;
      const leg = db.prepare('SELECT kind,transfer_id,pairable FROM m_finance_transactions WHERE id=?').get(r.partner);
      if (!leg || !leg.pairable || leg.transfer_id || (!other && leg.kind === 'transfer')) throw conflict();
      const pair = randomUUID();
      const update = db.prepare("UPDATE m_finance_transactions SET kind='transfer',transfer_id=?,prior_kind=? WHERE id=?");
      update.run(pair, r.baseKind, r.id);
      update.run(pair, other?.baseKind ?? leg.kind, r.partner);
      paired.add(r.id); paired.add(r.partner);
    }
    const select = db.prepare(importRow);
    const rows = Array.from(inserted.keys(), id => select.get(id) as ImportRow);
    return { result: { inserted: inserted.size }, undo: { batches, rows } };
  });
}
function unpair(db: ModuleDb, pair: string) {
  db.prepare('UPDATE m_finance_transactions SET kind=prior_kind,prior_kind=NULL,transfer_id=NULL WHERE transfer_id=?').run(pair);
}
export function undoImport(db: ModuleDb, undo: string[] | ReturnType<typeof commitImport>['undo']) {
  transaction(db, () => {
    if (!Array.isArray(undo)) {
      const select = db.prepare(importRow);
      for (const row of undo.rows) {
        const current = select.get(row.id);
        if (!current || current.label !== row.label || current.pairable !== row.pairable || current.baseKind !== row.baseKind) throw conflict();
      }
    }
    for (const id of Array.isArray(undo) ? undo : undo.batches) {
      for (const r of db.prepare('SELECT DISTINCT transfer_id FROM m_finance_transactions WHERE import_id=? AND transfer_id IS NOT NULL').all(id)) {
        unpair(db, String(r.transfer_id));
      }
      db.prepare('DELETE FROM m_finance_transactions WHERE import_id=?').run(id);
      db.prepare('DELETE FROM m_finance_imports WHERE id=?').run(id);
    }
  });
}
export const bankEdit = z.strictObject({ id: z.uuid(), label: z.string().trim().min(1).max(180).regex(/^\P{Cc}+$/u), kind: kinds });
type Prior = { id: string; label: string; kind: Kind; transfer_id: string | null; prior_kind: Kind | null; pairable: number };
const editFields = 'SELECT id,label,kind,transfer_id,prior_kind,pairable FROM m_finance_transactions WHERE ';
export function editBank(db: ModuleDb, edit: z.infer<typeof bankEdit>) {
  return transaction(db, () => {
    const row = db.prepare(editFields + 'id=? AND import_id IS NOT NULL').get(edit.id) as Prior | undefined;
    if (!row) throw new AppError('not_found');
    const undo = [row];
    if (row.transfer_id && edit.kind !== row.kind) {
      undo.push(...db.prepare(editFields + 'transfer_id=? AND id<>?').all(row.transfer_id, row.id) as Prior[]);
      unpair(db, row.transfer_id);
    }
    db.prepare('UPDATE m_finance_transactions SET label=?,kind=?,pairable=? WHERE id=?')
      .run(edit.label, edit.kind, edit.kind === row.kind ? row.pairable : 0, edit.id);
    return { undo: undo.map(before => ({ before, after: db.prepare(editFields + 'id=?').get(before.id) as Prior })) };
  });
}
export function undoBankEdit(db: ModuleDb, rows: { before: Prior; after: Prior }[]) {
  transaction(db, () => {
    for (const { after } of rows) {
      const current = db.prepare(editFields + 'id=?').get(after.id);
      if (!current || Object.entries(after).some(([key, value]) => current[key] !== value)) throw conflict();
    }
    for (const { before: r } of rows) db.prepare('UPDATE m_finance_transactions SET label=?,kind=?,transfer_id=?,prior_kind=?,pairable=? WHERE id=?')
      .run(r.label, r.kind, r.transfer_id, r.prior_kind, r.pairable, r.id);
  });
}
