import { closeSync, constants, copyFileSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { utils } from 'xlsx';
import { readBounded } from '../src/deployment/archive.ts';
import { readStatement, StatementError, statementLimit } from '../src/finance/workbook.ts';
import type { Cell, Statement } from '../src/finance/workbook.ts';

const words = (s: string) => new Set(s.split(' '));
const amounts = words('支出金額 存入金額 提 存 手續費 餘額 即時餘額 帳戶餘額 金額 支出 存入');
const descriptions = words('摘要 交易類別 狀態 類別 說明');
const headers = new Set([...amounts, ...descriptions, ...words('帳務日期 交易日期 交易時間 日期 時間 附註 備註 存摺備註 銀行代號/帳號 轉帳留言 財金序號')]);
const labels = words('查詢期間 查詢區間 查詢日期 期間 起 迄 至 帳號 戶名 幣別 新臺幣 臺幣 台幣 列印日期 交易明細 存款 活期 帳戶 資料 筆數 共 頁');
const review = '分享前請逐格檢查，尤其是摘要與交易類別。確認沒有人名、帳號、卡號或私人留言後，只分享這份遮罩樣本。';
const count = (n: number) => n.toLocaleString('en-US');
const display = (c?: Cell) => c?.w ?? (c?.v instanceof Date ? c.v.toISOString() : String(c?.v ?? ''));
const field = (s: string) => s.replace(/\r\n|[\r\n\u2028\u2029]/g, '↵').replace(/\t/g, '⇥');
const divideNines = (s: string) => s.replace(/9{4,}/g, run => run.match(/.{1,3}/g)!.join('·'));

export function shape(s: string, description = false): string {
  return s.replace(/[^\p{P}\p{Sc}\p{Zs}\t\r\n+~−]/gu, ch => {
    if (/\p{N}/u.test(ch)) return '9';
    if (/\p{Script=Han}/u.test(ch)) return description ? ch : '○';
    if (/\p{Script=Latin}/u.test(ch)) return description ? ch : 'x';
    return '○';
  });
}
const masked = (s: string, description = false) => field(divideNines(shape(s, description)));
function preamble(s: string) {
  return (s.match(/[\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+/gu) ?? [])
    .map(token => labels.has(token) ? token : masked(token)).join('');
}
function safeFormat(z = 'General') {
  // Custom formats may include literal names, numbers or messages in quotes.
  const tokens = z.match(/"[^"]*"|\\.|\[[^\]]*\]|[A-Za-z]+|./gu) ?? [];
  const safe = /^(?:General|yyyyMMdd|hhmmss|AM|PM|y{1,4}|m{1,5}|d{1,4}|h{1,2}|s{1,2}|e{1,3}|g{1,3}|NT|[年月日時分秒]|"(?:[年月日時分秒元]|NT\$|\$)"|\[\$-(?:404|409|zh-TW)\]|\[(?:Red|Black|h|m|s)\]|\\[ /.,:-]|[ 0#?@.,/:;()$%+-])$/i;
  return tokens.length && tokens.join('') === z && tokens.every(t => safe.test(t)) && !/\d{4}/.test(z) ? z : '自訂（已隱藏）';
}
function isDate(cell?: Cell) {
  if (!cell) return false;
  if (cell.t === 'd' && cell.v instanceof Date) return Number.isFinite(cell.v.getTime());
  if (cell.t === 'n' && typeof cell.v === 'number' && cell.v > 0 && cell.v < 2_958_466) return true;
  const s = String(cell.v ?? '').normalize('NFKC').trim().replace(/^\*/, '');
  const m = /^(?:民國\s*)?(\d{2,4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T]\d{1,2}:\d{2}.*)?$/.exec(s)
    ?? /^(\d{3,4})(\d{2})(\d{2})$/.exec(s);
  if (!m) return false;
  const year = Number(m[1]) + (m[1].length < 4 ? 1911 : 0);
  const d = new Date(0);
  d.setUTCFullYear(year, +m[2] - 1, +m[3]);
  return d.getUTCFullYear() === year && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
function decimals(n: number) {
  const [mantissa, exp = '0'] = String(n).split('e');
  return Math.max(0, (mantissa.split('.')[1]?.length ?? 0) - Number(exp));
}

type PrivateCell = { line: number; column: number; expected: string };
export function checkMasked(output: string, privateCells: PrivateCell[] = []) {
  const lines = output.split('\n');
  if (lines.some(line => /\p{Nd}{4}/u.test(line))) throw new StatementError('statement_privacy');
  let previous = -1, cells: string[] = [];
  for (const c of privateCells) {
    if (previous !== c.line) { previous = c.line; cells = lines[c.line]?.split('\t') ?? []; }
    if (cells[c.column] !== c.expected || /[^x9○⇥↵\p{P}\p{Sc}\p{Zs}+~−]/u.test(c.expected)) {
      throw new StatementError('statement_privacy');
    }
  }
}
export function maskStatement(statement: Statement) {
  const lines = ['銀行交易明細結構樣本', '格式：' + statement.format, '已加密：' + (statement.encrypted ? '是' : '否'),
    '工作表數：' + count(statement.sheets.length), '連續四位以上的遮罩數字以「·」每三位分開。'];
  const checks: PrivateCell[] = [];
  let dataRows = 0;
  for (const sheet of statement.sheets) {
    const { rows } = sheet;
    const header = rows.findIndex(row => new Set(row.map(c => display(c).trim()).filter(s => headers.has(s))).size >= 3);
    const names = (rows[header] ?? []).map(c => display(c).trim());
    const dateCol = names.findIndex(s => s.includes('日期'));
    let end = header + 1;
    if (header >= 0 && dateCol >= 0) while (end < rows.length && isDate(rows[end][dateCol])) end++;
    const n = header < 0 ? 0 : end - header - 1;
    dataRows += n;
    const headerCell = (s: string) => headers.has(s.trim()) ? field(s) : masked(s);
    const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
    const cols = Array.from({ length: width }, (_, c) => utils.encode_col(c));
    lines.push('', '工作表：' + (labels.has(sheet.name) ? sheet.name : masked(sheet.name)),
      '標題列：' + (header < 0 ? '未找到' : count(header + 1)),
      '欄位：' + cols.map((letter, c) => letter + '=' + headerCell(names[c] ?? '')).join('　'),
      '合併範圍：' + (sheet.merges.map(m => m.replace(/\d+/g, v => count(Number(v)))).join('、') || '無'),
      '資料列數：' + count(n));
    if (header < 0 || dateCol < 0) lines.push('提醒：未辨識出標題或日期欄，沒有保留任何交易摘要。');
    lines.push(['列', ...cols].join('\t'));
    const values = new Map<string, number>();
    for (const [r, row] of rows.entries()) {
      const cells = cols.map((_, c) => {
        const cell = row[c], raw = display(cell), name = names[c] ?? '';
        if (r === header) return headerCell(raw);
        if (r < header) return preamble(raw);
        if (header < 0 || r >= end) return masked(raw);
        if (/日期|時間/.test(name)) {
          return cell?.t === 'n' || cell?.t === 'd' ? '日期值 z=' + safeFormat(cell.z) + ' w=' + masked(raw) : masked(raw);
        }
        if (amounts.has(name)) {
          if (cell?.t === 'n' && typeof cell.v === 'number') return '數字 z=' + safeFormat(cell.z) +
            ' 小數=' + decimals(cell.v) + ' 號=' + (cell.v < 0 ? '-' : cell.v > 0 ? '+' : '0');
          return raw ? masked(raw) : '空白';
        }
        if (descriptions.has(name) && !(name === '摘要' && names.includes('交易類別'))) {
          const value = masked(raw, true);
          const key = name + '\t' + value;
          if (value) values.set(key, (values.get(key) ?? 0) + 1);
          return value;
        }
        checks.push({ line: lines.length, column: c + 1, expected: masked(raw) });
        return masked(raw);
      });
      lines.push([count(r + 1), ...cells].join('\t'));
    }
    lines.push('摘要類欄位出現的值');
    for (const [value, frequency] of values) lines.push(value + '\t' + count(frequency) + ' 筆');
    if (!values.size) lines.push('無');
  }
  lines.push('', review, '');
  const output = lines.join('\n');
  checkMasked(output, checks);
  return { output, dataRows };
}

async function hiddenPassword() {
  const input = process.stdin;
  if (!input.isTTY) throw new StatementError('statement_terminal');
  const wasRaw = input.isRaw;
  const decoder = new StringDecoder('utf8'), chars: string[] = [];
  process.stderr.write('請輸入檔案密碼（輸入時不會顯示）：');
  try {
    input.setRawMode(true);
    for await (const chunk of input.iterator({ destroyOnReturn: false })) {
      for (const ch of decoder.write(chunk)) {
        if (ch === '\r' || ch === '\n') return chars.join('');
        if (ch === '\x03' || ch === '\x04') throw new StatementError('statement_cancelled');
        if (ch === '\b' || ch === '\x7f') chars.pop();
        else if (!/\p{Cc}/u.test(ch)) chars.push(ch);
      }
    }
    throw new StatementError('statement_cancelled');
  } finally {
    chars.fill('');
    input.setRawMode(wasRaw);
    input.pause();
    process.stderr.write('\n');
  }
}
function report(error: StatementError) {
  console.error(['發生什麼事：' + error.message, '影響：這次未完成目前檔案的遮罩。',
    '你的資料：原檔未變更，處理過程只在本機進行。', '怎麼解決：' + error.fix, '錯誤代碼：' + error.code].join('\n'));
}
async function openStatement(bytes: Buffer) {
  try { return readStatement(bytes); }
  catch (e) { if (!(e instanceof StatementError) || e.code !== 'statement_password_required') throw e; }
  for (let attempt = 1; ; attempt++) {
    const password = await hiddenPassword();
    try { return readStatement(bytes, password); }
    catch (e) {
      if (!(e instanceof StatementError) || e.code !== 'statement_password' || attempt >= 3) throw e;
      report(e);
    }
  }
}
function writeSample(path: string, output: string, force: boolean) {
  const temp = join(dirname(path), '.pm-mask-' + randomUUID());
  let staged = false;
  try {
    const fd = openSync(temp, 'wx', 0o600);
    staged = true;
    try { writeFileSync(fd, '\ufeff' + output); } finally { closeSync(fd); }
    if (force) renameSync(temp, path);
    else copyFileSync(temp, path, constants.COPYFILE_EXCL);
  } catch (e) {
    throw new StatementError((e as NodeJS.ErrnoException).code === 'EEXIST' ? 'statement_exists' : 'statement_write');
  } finally {
    if (staged && lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
  }
}
async function main(args: string[]) {
  const force = args.includes('--force');
  const paths = args.filter(a => a !== '--force');
  if (!paths.length || paths.some(p => !p || p.startsWith('-') || /[\p{Cc}\p{Cf}]/u.test(p))) throw new StatementError('statement_usage');
  for (const file of paths) {
    const path = resolve(file) + '.masked.txt';
    if (paths.some(p => resolve(p).toLowerCase() === path.toLowerCase())) throw new StatementError('statement_usage');
    if (!force && lstatSync(path, { throwIfNoEntry: false })) throw new StatementError('statement_exists');
    let bytes: Buffer;
    try {
      if (lstatSync(file).size > statementLimit) throw new StatementError('statement_limit');
      bytes = readBounded(file, statementLimit);
    } catch (e) { if (e instanceof StatementError) throw e; throw new StatementError('statement_read'); }
    try {
      const statement = await openStatement(bytes);
      const { output, dataRows } = maskStatement(statement);
      writeSample(path, output, force);
      console.log(path + '\n格式：' + statement.format + '　工作表數：' + statement.sheets.length + '　資料列數：' + dataRows);
    } finally { bytes.fill(0); }
  }
}
if (import.meta.main) main(process.argv.slice(2)).catch(e => {
  report(e instanceof StatementError ? e : new StatementError('statement_read'));
  process.exitCode = e instanceof StatementError && e.code === 'statement_cancelled' ? 130 : 1;
});
