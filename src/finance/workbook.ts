import { createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { crc32, inflateRawSync } from 'node:zlib';
import * as XLSX from 'xlsx';

export const statementLimit = 20 * 1024 * 1024;
const maxRows = 20_000, maxCols = 256, maxSheets = 32, maxCells = 1_000_000;
const utf8 = new TextDecoder('utf-8', { fatal: true });
export type Cell = Pick<XLSX.CellObject, 't' | 'w'> & { v: XLSX.CellObject['v']; z?: string };
export type Statement = {
  format: 'xlsx' | 'xls-biff' | 'xls-html' | 'csv'; encrypted: boolean;
  sheets: { name: string; rows: Cell[][]; merges: string[] }[];
};

const problems = {
  statement_password: ['輸入的密碼無法開啟這份檔案。', '請確認使用銀行設定的開檔密碼，並檢查大小寫。'],
  statement_password_required: ['這份 Excel 檔需要開檔密碼。', '請在自己電腦的 PowerShell 輸入密碼。'],
  statement_unsupported: ['這份檔案的格式或加密方式尚未支援。', '請用 Excel 在本機另存為 .xlsx，或重新匯出 UTF-8 CSV。'],
  statement_corrupt: ['無法完整讀取或驗證這份試算表。', '請從銀行重新下載檔案，再試一次。'],
  statement_limit: ['檔案或解密運算量超過讀取上限。檔案限 20 MB、解壓後限 64 MB，最多 32 張工作表，每張最多 20,000 列、256 欄，全檔最多一百萬格。', '請縮短匯出期間，或只保留需要的工作表。'],
  statement_privacy: ['遮罩自我檢查發現可能外洩的資料。', '請勿分享原檔。只需將錯誤代碼告知維護人員。'],
  statement_read: ['無法讀取指定的檔案。', '請確認路徑正確、檔案可讀，並將有空格的路徑放在雙引號內。'],
  statement_write: ['無法寫入遮罩樣本。', '請確認原檔旁的資料夾可寫入，並關閉開啟中的樣本。'],
  statement_exists: ['同名的遮罩樣本已經存在。', '請先檢查舊樣本。確定取代時，再加上 --force。'],
  statement_terminal: ['目前的視窗無法安全地隱藏密碼輸入。', '請直接在自己的 PowerShell 執行指令，不要使用管線傳入密碼。'],
  statement_cancelled: ['已取消輸入密碼。', '準備好後可重新執行指令。'],
  statement_usage: ['沒有可處理的檔案，或參數無法辨識。', '請執行 npm run mask -- "檔案路徑"，只在隱藏輸入提示出現後輸入密碼。']
} as const;

export class StatementError extends Error {
  code: keyof typeof problems;
  fix: string;
  constructor(code: keyof typeof problems, detail = '') {
    super(problems[code][0] + detail);
    this.code = code;
    this.fix = problems[code][1];
  }
}
function corrupt(): never { throw new StatementError('statement_corrupt'); }
function limit(): never { throw new StatementError('statement_limit'); }
function unsupported(detail: string): never { throw new StatementError('statement_unsupported', detail); }
const hash = (alg: string, ...inputs: Buffer[]) => {
  const h = createHash(alg);
  for (const input of inputs) h.update(input);
  return h.digest();
};
function counter(value: number) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value);
  return b;
}
function stretch(password: string, alg: string, salt: Buffer, spins: number) {
  if (!Number.isSafeInteger(spins) || spins < 0 || spins > 1_000_000) limit();
  const pass = Buffer.from(password, 'utf16le');
  let h = hash(alg, salt, pass);
  pass.fill(0);
  const index = counter(0);
  for (let i = 0; i < spins; i++) {
    index.writeUInt32LE(i);
    h = hash(alg, index, h);
  }
  return h;
}
function aes(data: Buffer, key: Buffer, iv: Buffer | null) {
  const decipher = createDecipheriv('aes-' + key.length * 8 + (iv ? '-cbc' : '-ecb'), key, iv);
  decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}
function checkPassword(actual: Buffer, expected: Buffer) {
  if (actual.length !== expected.length) corrupt();
  if (!timingSafeEqual(actual, expected)) throw new StatementError('statement_password');
}
function b64(value: string | undefined) {
  if (!value || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) corrupt();
  return Buffer.from(value, 'base64');
}
function fit(bytes: Buffer, size: number) {
  if (bytes.length >= size) return bytes.subarray(0, size);
  return Buffer.concat([bytes, Buffer.alloc(size - bytes.length, 0x36)]);
}
function agile(info: Buffer, pkg: Buffer, size: number, password: string) {
  if (info.length > 65536) limit();
  const xml = utf8.decode(info.subarray(8));
  function attributes(tag: string, passwordKey = false) {
    const tags = xml.matchAll(new RegExp('<(?:[\\w.-]+:)?' + tag + '\\b([^<>]*)/?>', 'g'));
    for (const match of tags) {
      const attrs: Record<string, string> = Object.fromEntries(Array.from(
        match[1].matchAll(/([\w:.-]+)\s*=\s*(["'])(.*?)\2/gs), m => [m[1], m[3]]));
      if (!passwordKey || attrs.encryptedVerifierHashInput) return attrs;
    }
  }
  const key = attributes('encryptedKey', true), data = attributes('keyData');
  if (!key) unsupported('此檔沒有支援的密碼加密金鑰。');
  if (!data) corrupt();
  function params(a: Record<string, string>) {
    if (a.cipherAlgorithm !== 'AES' || a.cipherChaining !== 'ChainingModeCBC' ||
        !['128', '256'].includes(a.keyBits) || !['SHA1', 'SHA512'].includes(a.hashAlgorithm)) {
      unsupported('此 Agile 加密組合不在 AES-CBC、SHA-1 或 SHA-512 的支援範圍。');
    }
    const salt = b64(a.saltValue);
    const hashSize = a.hashAlgorithm === 'SHA1' ? 20 : 64;
    if (a.blockSize !== '16' || a.saltSize !== '16' || salt.length !== 16 || Number(a.hashSize) !== hashSize) corrupt();
    return { salt, hashSize, alg: a.hashAlgorithm.toLowerCase(), keySize: Number(a.keyBits) / 8 };
  }
  const p = params(key), d = params(data);
  if (!/^\d+$/.test(key.spinCount)) corrupt();
  const h = stretch(password, p.alg, p.salt, Number(key.spinCount));
  function unwrap(value: string, block: string) {
    const k = fit(hash(p.alg, h, Buffer.from(block, 'hex')), p.keySize);
    return aes(b64(value), k, p.salt);
  }
  const verifier = unwrap(key.encryptedVerifierHashInput, 'fea7d2763b4b9e79');
  if (verifier.length !== 16) corrupt();
  checkPassword(unwrap(key.encryptedVerifierHashValue, 'd7aa0f6d3061344e').subarray(0, p.hashSize), hash(p.alg, verifier));
  const secret = unwrap(key.encryptedKeyValue, '146e0be7abacd0d6').subarray(0, d.keySize);
  if (secret.length !== d.keySize) corrupt();
  const iv = (block: Buffer) => fit(hash(d.alg, d.salt, block), 16);
  try {
    const integrity = attributes('dataIntegrity');
    if (integrity) {
      const mac = (field: string, block: string) => aes(b64(integrity[field]), secret, iv(Buffer.from(block, 'hex'))).subarray(0, d.hashSize);
      const expected = mac('encryptedHmacValue', 'a0677f02b22c8433');
      const actual = createHmac(d.alg, mac('encryptedHmacKey', '5fb2ad010cb9e1f6')).update(pkg).digest();
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) corrupt();
    }
    const plain = Buffer.alloc(size);
    for (let i = 0; i < size; i += 4096) {
      aes(pkg.subarray(8 + i, 8 + i + 4096), secret, iv(counter(i / 4096))).copy(plain, i);
    }
    return plain;
  } finally { secret.fill(0); h.fill(0); }
}
function standard(info: Buffer, pkg: Buffer, size: number, password: string) {
  const header = info.readUInt32LE(8);
  if (header < 32 || 12 + header > info.length) corrupt();
  const algorithm = info.readUInt32LE(20), bits = info.readUInt32LE(28);
  if (algorithm === 0x6801) unsupported('此 Office 檔使用舊式 RC4 加密。');
  if (![0x660e, 0x660f, 0x6610].includes(algorithm) || bits !== (algorithm - 0x660e) * 64 + 128 ||
      info.readUInt32LE(24) !== 0x8004) unsupported('此 Standard 加密不是支援的 AES／SHA-1 組合。');
  const v = info.subarray(12 + header);
  if (v.length < 72 || v.readUInt32LE() !== 16 || v.readUInt32LE(36) !== 20) corrupt();
  const h = hash('sha1', stretch(password, 'sha1', v.subarray(4, 20), 50000), counter(0));
  const pads = [0x36, 0x5c].map(byte => {
    const pad = Buffer.alloc(64, byte);
    for (let i = 0; i < h.length; i++) pad[i] ^= h[i];
    return hash('sha1', pad);
  });
  const key = Buffer.concat(pads).subarray(0, bits / 8);
  try {
    checkPassword(aes(v.subarray(40, 72), key, null).subarray(0, 20), hash('sha1', aes(v.subarray(20, 36), key, null)));
    return aes(pkg.subarray(8), key, null).subarray(0, size);
  } finally { key.fill(0); }
}
function decrypt(info: Buffer, pkg: Buffer, password?: string) {
  const major = info.readUInt16LE(0), minor = info.readUInt16LE(2);
  const isAgile = major === 4 && minor === 4;
  if (!isAgile && !(major >= 2 && major <= 4 && minor === 2)) unsupported('此 Office 加密版本不受支援。');
  if (password === undefined) throw new StatementError('statement_password_required');
  const size = pkg.readBigUInt64LE();
  if (size > BigInt(statementLimit)) limit();
  if (!size || pkg.length !== 8 + Math.ceil(Number(size) / 16) * 16) corrupt();
  return (isAgile ? agile : standard)(info, pkg, Number(size), password);
}

// Check expanded sizes before handing the ZIP to SheetJS, including descriptor-based ZIP entries.
function checkZip(bytes: Buffer) {
  const end = bytes.lastIndexOf(Buffer.from('504b0506', 'hex'));
  if (end < 0 || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length) corrupt();
  const count = bytes.readUInt16LE(end + 10);
  if (bytes.readUInt32LE(end + 4) || count !== bytes.readUInt16LE(end + 8)) unsupported('此檔是分卷 ZIP。');
  if (count > 4096) limit();
  let pos = bytes.readUInt32LE(end + 16), expanded = 0;
  const names = new Set<string>();
  for (let i = 0; i < count; i++) {
    if (bytes.readUInt32LE(pos) !== 0x02014b50) corrupt();
    const local = bytes.readUInt32LE(pos + 42);
    if (bytes.readUInt32LE(local) !== 0x04034b50) corrupt();
    const compressed = bytes.readUInt32LE(pos + 20), size = bytes.readUInt32LE(pos + 24);
    expanded += size;
    if (expanded > 64 * 1024 * 1024 || bytes.readUInt32LE(local + 22) > size) limit();
    const nameLen = bytes.readUInt16LE(pos + 28), extraLen = bytes.readUInt16LE(pos + 30);
    const name = bytes.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    if (names.has(name)) corrupt();
    names.add(name);
    const localExtra = local + 30 + bytes.readUInt16LE(local + 26);
    if (bytes.subarray(local + 30, localExtra).toString('utf8') !== name) corrupt();
    const start = localExtra + bytes.readUInt16LE(local + 28);
    for (const [first, last] of [[localExtra, start], [pos + 46 + nameLen, pos + 46 + nameLen + extraLen]]) {
      for (let p = first; p < last;) {
        if (bytes.readUInt16LE(p) === 1) unsupported('此檔使用 ZIP64。');
        p += 4 + bytes.readUInt16LE(p + 2);
        if (p > last) corrupt();
      }
    }
    const method = bytes.readUInt16LE(local + 8);
    if (bytes.readUInt16LE(local + 6) & 0x2041 || ![0, 8].includes(method)) unsupported('此 ZIP 壓縮或加密方式不受支援。');
    if (bytes.readUInt32LE(local + 18) > compressed || start + compressed > bytes.length) corrupt();
    const block = bytes.subarray(start, start + compressed);
    const plain = method === 8 ? inflateRawSync(block, { maxOutputLength: Math.max(1, size) }) : block;
    if (plain.length !== size || crc32(plain) !== bytes.readUInt32LE(pos + 16)) corrupt();
    pos += 46 + nameLen + extraLen + bytes.readUInt16LE(pos + 32);
  }
  if (pos !== end) corrupt();
  if (!names.has('[Content_Types].xml') || !names.has('xl/workbook.xml')) unsupported('ZIP 內沒有 XLSX 活頁簿。');
}

export function readStatement(bytes: Buffer, password?: string): Statement {
  if (bytes.length > statementLimit) limit();
  if (!bytes.length) corrupt();
  let decrypted: Buffer | undefined;
  // SheetJS can log unexpected workbook names or records synchronously. Never forward its diagnostics.
  const { log, warn, error } = console;
  console.log = console.warn = console.error = () => {};
  try {
    let format: Statement['format'];
    let input: Buffer | string = bytes;
    if (bytes.subarray(0, 4).equals(Buffer.from('d0cf11e0', 'hex'))) {
      const cfb = XLSX.CFB.read(bytes, { type: 'buffer' });
      const stream = (name: string): Buffer | undefined => {
        const file = XLSX.CFB.find(cfb, '/' + name);
        return file && file.type === 2 ? Buffer.from(file.content) : undefined;
      };
      const info = stream('EncryptionInfo'), pkg = stream('EncryptedPackage');
      if (info || pkg) {
        if (!info || !pkg) corrupt();
        input = decrypted = decrypt(info, pkg, password);
        format = 'xlsx';
      } else {
        const book = stream('Workbook') ?? stream('Book');
        if (!book) unsupported('此複合文件沒有 Excel 工作表。');
        for (let p = 0; p + 4 <= book.length; p += 4 + book.readUInt16LE(p + 2)) {
          if (book.readUInt16LE(p) === 0x2f) unsupported('此舊版 XLS 使用 FilePass（RC4 或 XOR）加密。');
        }
        format = 'xls-biff';
      }
    } else if (bytes[0] === 0x50 && bytes[1] === 0x4b) format = 'xlsx';
    else {
      try { input = utf8.decode(bytes); }
      catch { unsupported('文字檔不是有效的 UTF-8，可能使用 Big5 編碼。'); }
      if (/[\u0000-\u0008\u000b\u000e-\u001f]/.test(input)) unsupported('此二進位檔不是支援的銀行試算表。');
      format = input.trimStart().startsWith('<') ? 'xls-html' : 'csv';
      if (format === 'xls-html' && !/<table[\s>]/i.test(input)) unsupported('HTML 內沒有表格。');
    }
    if (format === 'xlsx') checkZip(input as Buffer);
    const wb = XLSX.read(input, { type: typeof input === 'string' ? 'string' : 'buffer', raw: true, dense: true,
      cellNF: true, cellText: true, cellFormula: false, cellHTML: false, bookVBA: false, sheetRows: maxRows + 1 });
    if (wb.SheetNames.length > maxSheets) limit();
    let used = 0;
    const sheets = wb.SheetNames.map(name => {
      const sheet = wb.Sheets[name], grid = sheet['!data'] ?? [];
      const merges = sheet['!merges'] ?? [];
      const range = XLSX.utils.decode_range(sheet['!fullref'] ?? sheet['!ref'] ?? 'A1');
      if (range.e.r >= maxRows || range.e.c >= maxCols || grid.length > maxRows ||
          merges.some(m => m.e.r >= maxRows || m.e.c >= maxCols)) limit();
      const width = grid.reduce((max, row) => Math.max(max, row?.length ?? 0), 0);
      if (width > maxCols || (used += grid.length * width) > maxCells) limit();
      const rows = Array.from({ length: grid.length }, (_, r) => {
        const row = grid[r] ?? [];
        return Array.from({ length: row.length }, (_, c): Cell => {
          const cell = row[c];
          return cell ? { t: cell.t, v: cell.v, w: cell.w, z: cell.z === undefined ? undefined : String(cell.z) } : { t: 'z', v: undefined };
        });
      });
      return { name, rows, merges: merges.map(m => XLSX.utils.encode_range(m)) };
    });
    if (!sheets.length) corrupt();
    return { format, encrypted: !!decrypted, sheets };
  } catch (e) { if (e instanceof StatementError) throw e; return corrupt(); }
  finally { console.log = log; console.warn = warn; console.error = error; decrypted?.fill(0); }
}
