import { createHash } from 'node:crypto';
import { utils } from 'xlsx';
import { z } from 'zod';
import type { Cell, Statement } from './workbook.ts';

const layouts = {
  fubon: '帳務日期 交易時間 摘要 支出金額 存入金額 即時餘額 附註',
  first: '交易日期 交易類別 支出金額 存入金額 餘額 狀態 備註 摘要',
  esun: '交易日期 交易時間 摘要 提 手續費 存 帳戶餘額 存摺備註 銀行代號/帳號 轉帳留言 財金序號'
};
export const bankNames = { fubon: '富邦', first: '第一', esun: '玉山' };
export type Bank = keyof typeof layouts;
export const kinds = z.enum(['expense', 'income', 'transfer']);
export type Kind = z.infer<typeof kinds>;
export type BankRow = {
  ref: string; row: number; day: string; time: string; direction: 'in' | 'out';
  amount: number; balance: number; label: string; note: string; starred: boolean; fingerprint: string;
};
export type AccountSheet = {
  bank: Bank; account: string; last4: string; from: string; to: string;
  rows: BankRow[]; failures: number[]
};
export class LayoutError extends Error { }
const value = (cell?: Cell) => String(cell?.v ?? '').trim();
function date(s: string) {
  const iso = s.replaceAll('/', '-');
  return z.iso.date().safeParse(iso).success ? iso : '';
}
const digest = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
export function decimal(n: bigint): string {
  if (n < 0n) return '-' + decimal(-n);
  const s = n.toString().padStart(4, '0');
  const part = s.slice(-3).replace(/0+$/, '');
  return s.slice(0, -3) + (part ? '.' + part : '');
}
function privateText(s: string) {
  return s.replace(/[0-9０-９](?:[ 　－-]?[0-9０-９]){6,}/g, digits =>
    '‧' + digits.normalize('NFKC').replace(/\D/g, '').slice(-4));
}
function amount(cell: Cell | undefined, signed: boolean, fail: () => never) {
  const s = value(cell);
  if (!s && !signed) return 0;
  if (!cell || !['n', 's'].includes(cell.t) || !/^-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,3})?$/.test(s)) return fail();
  const [whole, part = ''] = s.replaceAll(',', '').split('.');
  const milli = Number(whole + part.padEnd(3, '0'));
  if (!Number.isSafeInteger(milli) || (!signed && milli < 0)) return fail();
  return milli;
}
function balanceFailures(rows: BankRow[], descending: boolean) {
  const ordered = descending ? rows.slice().reverse() : rows;
  return ordered.slice(1).filter((r, i) => {
    const prev = ordered[i];
    return prev.day + prev.time > r.day + r.time ||
      BigInt(r.balance) !== BigInt(prev.balance) + BigInt(r.amount) * (r.direction === 'in' ? 1n : -1n);
  }).map(r => r.row);
}
export function parseDeposits(book: Statement): AccountSheet[] {
  const result: AccountSheet[] = [];
  for (const sheet of book.sheets) {
    const header = sheet.rows.findIndex(r => r.some(c => ['帳務日期', '交易日期'].includes(value(c))) &&
      r.some(c => ['即時餘額', '餘額', '帳戶餘額'].includes(value(c))));
    if (header < 0) {
      if (result[0]?.bank === 'first') continue;
      if (sheet.rows.some(row => row.some(c => value(c)))) throw new LayoutError('工作表的欄位無法辨識。請匯出銀行原始存款交易明細。');
      continue;
    }
    const names = sheet.rows[header].map(c => value(c));
    const bank = (Object.keys(layouts) as Bank[]).find(b => layouts[b].split(' ').every(col =>
      names.filter(name => name === col).length === 1));
    if (!bank) throw new LayoutError('缺少必要欄位，或欄位名稱重複。請重新匯出存款明細。');
    const pre = sheet.rows.slice(0, header);
    const acctRow = pre.find(r => value(r[0]) === '帳號');
    const length = { first: 11, fubon: 14, esun: 13 }[bank];
    const digits = [acctRow?.[1]?.w, value(acctRow?.[1])].map(s => s?.trim().match(/^\d+/)?.[0])
      .find(number => number?.length === length);
    if (!digits) throw new LayoutError('無法辨識帳號末四碼。請保留明細的帳號標題列。');
    const period = pre.flat().map(value).map(s => s.match(/(\d{4}\/\d{2}\/\d{2})\s*[~～-]\s*(\d{4}\/\d{2}\/\d{2})/)).find(Boolean);
    const from = date(period?.[1] ?? ''), to = date(period?.[2] ?? '');
    if (!from || !to || from > to) throw new LayoutError('無法辨識查詢期間。請保留完整日期範圍。');
    const last4 = digits.slice(-4), account = bank + ':' + last4;
    if (result.some(group => group.account === account)) throw new LayoutError('同一帳戶出現在多張工作表。請每個帳戶各匯出一張明細。');
    const rows: BankRow[] = [];
    const occurrences = new Map<string, number>();
    for (let i = header + 1; i < sheet.rows.length; i++) {
      const row = sheet.rows[i], get = (col: string) => row[names.indexOf(col)];
      const invalid = (col: string): never => { throw new LayoutError('第 ' + (i + 1) + ' 列、' + utils.encode_col(names.indexOf(col)) + ' 欄格式不符。'); };
      const val = (col: string, signed = false) => amount(get(col), signed, () => invalid(col));
      const dateCol = bank === 'fubon' ? '帳務日期' : '交易日期';
      const raw = value(get(dateCol));
      if (!raw && !row.some(cell => value(cell))) break;
      if (bank === 'esun' && !/^\*?\d{4}\/\d{2}\/\d{2}$/.test(raw)) break;
      const starred = bank === 'esun' && raw.startsWith('*');
      const dayText = (starred ? raw.slice(1) : raw).split(' ')[0];
      const stamp = bank === 'esun' ? dayText + ' ' + value(get('交易時間')) : bank === 'first' ? raw : value(get('交易時間'));
      const match = /^(\d{4}\/\d{2}\/\d{2})\s+([01]\d|2[0-3]):([0-5]\d):([0-5]\d)$/.exec(stamp);
      if (!date(dayText)) invalid(dateCol);
      if (!match || !date(match[1])) throw new LayoutError('第 ' + (i + 1) + ' 列的交易日期或時間不完整。');
      const day = date(match[1]), time = match.slice(2).join(':');
      const expense = bank === 'esun' ? '提' : '支出金額', income = bank === 'esun' ? '存' : '存入金額';
      const incoming = val(income), fee = bank === 'esun' ? val('手續費') : 0;
      // E.SUN lists the fee on incoming transfers without deducting it.
      const out = val(expense) + (incoming ? 0 : fee);
      if (!Number.isSafeInteger(out) || Boolean(out) === Boolean(incoming)) invalid(expense);
      const balance = val({ esun: '帳戶餘額', fubon: '即時餘額', first: '餘額' }[bank], true);
      const direction = incoming ? 'in' : 'out', milli = incoming || out;
      const label = privateText(value(get(bank === 'first' ? '交易類別' : '摘要')));
      const notes = { first: ['備註', '摘要'], fubon: ['附註'], esun: ['存摺備註', '銀行代號/帳號', '轉帳留言', '財金序號'] }[bank];
      const note = notes.map(k => {
        const raw = value(get(k));
        if (k === '財金序號' && /^\d+$/.test(raw) && !raw.includes(digits) &&
            !value(get('銀行代號/帳號')).includes(raw)) return raw;
        return privateText(raw);
      }).filter(Boolean).join('\n');
      const tuple = [account, day, time, direction, milli, balance, label];
      const key = JSON.stringify(tuple), index = occurrences.get(key) ?? 0;
      occurrences.set(key, index + 1);
      rows.push({
        ref: result.length + '-' + (i + 1), row: i + 1, day, time, direction, amount: milli,
        balance, label, note, starred, fingerprint: digest([...tuple, index])
      });
    }
    const ascending = balanceFailures(rows, false), descending = balanceFailures(rows, true);
    // Equal timestamps can appear in either posting order; only a complete balance chain passes.
    const order = rows.length ? (rows[0].day + rows[0].time).localeCompare(rows.at(-1)!.day + rows.at(-1)!.time) : 0;
    const failures = order < 0 ? ascending : order > 0 ? descending : ascending.length <= descending.length ? ascending : descending;
    result.push({ bank, account, last4, from, to, rows, failures });
  }
  if (!result.length) throw new LayoutError('找不到富邦、第一或玉山的存款明細。');
  if (result.reduce((n, s) => n + s.rows.length, 0) > 2000) throw new LayoutError('每次最多匯入兩千筆。請縮短查詢期間再匯出。');
  return result;
}
