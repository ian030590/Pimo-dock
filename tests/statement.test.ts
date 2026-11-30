import assert from 'node:assert/strict';
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as X from 'xlsx';
import { readStatement, statementLimit } from '../src/finance/workbook.ts';
import { checkMasked, maskStatement, shape } from '../tools/mask-statement.ts';
import { verifyRelease } from '../src/deployment/archive.ts';
import { fixtureRelease } from './fixtures/release.ts';
import { deposit, esunRows, firstRows } from './fixtures/deposits.ts';
import { parseDeposits } from '../src/finance/statements.ts';
import { enroll, harness, loadStepUp } from './fixtures/harness.ts';
import { fileURLToPath } from 'node:url';
import { unseal, derive } from '../src/core/crypto.ts';

const fubon = '帳務日期 交易時間 摘要 支出金額 存入金額 即時餘額 附註'.split(' ');
const first = '交易日期 交易類別 支出金額 存入金額 餘額 狀態 備註 摘要'.split(' ');
const esun = '交易日期 交易時間 摘要 提 手續費 存 帳戶餘額 存摺備註 銀行代號/帳號 轉帳留言 財金序號'.split(' ');
function bank(columns: string[], header: number, kind: 'xlsx' | 'biff8') {
  const rows: unknown[][] = Array.from({ length: header - 1 }, () => []);
  rows[0] = ['戶名：王假名', '帳號：123456789876', '非公開 Alice'];
  const periodRow = columns === fubon ? 4 : columns === first ? 0 : 2;
  rows[periodRow][columns === first ? 5 : 1] = '查詢期間：2025/01/01 ~ 2025/01/31';
  rows.push(columns);
  const row = columns.map(s => s.includes('日期') ? 45678 : s.includes('時間') ? .5 :
    ['摘要', '交易類別', '狀態'].includes(s) ? 'ATM 轉入單號123456' :
    ['支出金額', '提', '手續費'].includes(s) ? -123.456 : ['存', '存入金額'].includes(s) ? null :
    s.includes('餘額') ? 0 : '林私名 SecretNote 527799887766');
  rows.push(row, row, ['合計', '私人結語 9876543'], ['2025/01/01', '尾端機密']);
  const ws = X.utils.aoa_to_sheet(rows);
  for (const r of [header, header + 1]) {
    ws[X.utils.encode_cell({ r, c: 0 })].z = 'yyyy/mm/dd';
    const time = columns.indexOf('交易時間');
    if (time >= 0) ws[X.utils.encode_cell({ r, c: time })].z = 'hh:mm';
    ws[X.utils.encode_cell({ r, c: columns.includes('提') ? 3 : columns.indexOf('支出金額') })].z = '#,##0.000';
  }
  if (columns === first) ws['!merges'] = [X.utils.decode_range('F1:G1')];
  const wb = X.utils.book_new();
  X.utils.book_append_sheet(wb, ws, '王戶名Alice1234');
  return Buffer.from(X.write(wb, { type: 'buffer', bookType: kind, compression: true }));
}
for (const [columns, header, type] of [[first, 4, 'biff8'], [fubon, 7, 'biff8'], [esun, 7, 'xlsx']] as const) {
  test('masks synthetic ' + columns.length + '-column receipt from its named headers', () => {
    const statement = readStatement(bank(columns, header, type));
    assert.equal(statement.encrypted, false);
    assert.equal(statement.format, type === 'biff8' ? 'xls-biff' : 'xlsx');
    assert.deepEqual(statement.sheets[0].rows[header - 1].map(c => c.v), columns);
    const { output, dataRows } = maskStatement(statement);
    assert.equal(dataRows, 2);
    assert.ok(output.includes('標題列：' + header));
    assert.ok(output.includes('查詢期間：999·9/99/99'));
    assert.ok(output.includes('日期值 z=yyyy/mm/dd w=999·9/99/99'));
    assert.ok(output.includes('數字 z=#,##0.000 小數=3 號=-'));
    assert.ok(output.includes('空白'));
    assert.ok(output.includes('小數=0 號=0'));
    assert.ok(output.includes((columns === first ? '交易類別' : '摘要') + '\tATM 轉入單號999·999\t2 筆'));
    if (columns === first) assert.ok(output.includes('H=摘要') && output.includes('F1:G1'));
    assert.doesNotMatch(output, /林私名|SecretNote|王戶名|Alice|私人結語|尾端機密|45678|123\.456|\d{4}/);
  });
}

test('recognises disguised HTML and UTF-8 CSV with and without BOM, uses conservative column and footer rules', () => {
  const table = '<table><tr><td colspan="2">戶名：假人</td></tr><tr><td>日期</td><td>金額</td><td>說明</td><td>私欄</td></tr>' +
    '<tr><td>民國114年1月2日</td><td>$4,321.00</td><td>ATM78</td><td>林小姐Alpha</td></tr><tr><td>總計</td><td>4321</td><td>私人尾頁</td></tr></table>';
  const html = readStatement(Buffer.from(table));
  assert.equal(html.format, 'xls-html');
  assert.deepEqual(html.sheets[0].merges, ['A1:B1']);
  const sample = maskStatement(html);
  assert.equal(sample.dataRows, 1);
  assert.ok(sample.output.includes('D=○○') && sample.output.includes('$9,999.99'));
  assert.doesNotMatch(sample.output, /私人尾頁|林小姐|Alpha|假人|私欄/);
  const csv = '日期,金額,說明,備註\r\n114/01/03,-30.01,購物34,Ｐｅｒｓｏｎ私人１２３４';
  for (const pre of ['', '\ufeff']) {
    const parsed = readStatement(Buffer.from(pre + csv));
    assert.equal(parsed.format, 'csv');
    assert.equal(maskStatement(parsed).dataRows, 1);
    assert.doesNotMatch(maskStatement(parsed).output, /１２３４|Ｐｅｒｓｏｎ|114\/01|私人１２/);
  }
  assert.throws(() => readStatement(Buffer.from([0xa4, 0xa4])), { code: 'statement_unsupported' });
  assert.equal(shape('ＡＢ 王○/１２３４'), 'xx ○○/9999');
  assert.throws(() => checkMasked('附註\t1234999'), { code: 'statement_privacy' });
  assert.throws(() => checkMasked('1\t林私名', [{ line: 0, column: 1, expected: '○○○' }]), { code: 'statement_privacy' });
  const noHeader = maskStatement(readStatement(Buffer.from('123456,王小姐\n2025/01/02,保密資料')));
  assert.equal(noHeader.dataRows, 0);
  assert.doesNotMatch(noHeader.output, /王小姐|保密資料|123456/);
});

test('masks custom number formats and rejects oversize sheets, invalid ZIPs and encrypted legacy BIFF', () => {
  const receipt = readStatement(bank(esun, 7, 'xlsx'));
  const cell = receipt.sheets[0].rows[7][3];
  cell.z = '0.00"私密訊息123456"';
  assert.doesNotMatch(maskStatement(receipt).output, /私密訊息|123456/);
  assert.throws(() => readStatement(Buffer.alloc(statementLimit + 1)), { code: 'statement_limit' });
  assert.throws(() => readStatement(Buffer.from('PKbroken')), { code: 'statement_corrupt' });
  const wb = X.utils.book_new(), ws = X.utils.aoa_to_sheet([Array(257).fill(1)]);
  X.utils.book_append_sheet(wb, ws);
  assert.throws(() => readStatement(X.write(wb, { type: 'buffer', bookType: 'xlsx' })), { code: 'statement_limit' });
  for (let i = 0; i < 32; i++) X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([]));
  assert.throws(() => readStatement(X.write(wb, { type: 'buffer', bookType: 'xlsx' })), { code: 'statement_limit' });
  assert.throws(() => readStatement(Buffer.from('a,b\n'.repeat(20001))), { code: 'statement_limit' });
  const cfb = X.CFB.utils.cfb_new();
  X.CFB.utils.cfb_add(cfb, 'Workbook', Buffer.from('0908020000062f00040001000100', 'hex'));
  assert.throws(() => readStatement(X.CFB.write(cfb, { type: 'buffer' })), { code: 'statement_unsupported' });
});

test('the reader exposes cached values and number formats without formulas or hyperlink targets', () => {
  const wb = X.utils.book_new(), ws = X.utils.aoa_to_sheet([[13]]);
  ws.A1.f = '10+4';
  ws.A1.z = '0.00';
  ws.A1.l = { Target: 'urn:statement-test:private' };
  X.utils.book_append_sheet(wb, ws);
  const cell = readStatement(X.write(wb, { type: 'buffer', bookType: 'xlsx' })).sheets[0].rows[0][0];
  assert.deepEqual(cell, { t: 'n', v: 13, w: '13.00', z: '0.00' });
});

const digest = (alg: string, ...blocks: Buffer[]) => createHash(alg).update(Buffer.concat(blocks)).digest();
function le(n: number, length = 4) {
  const b = Buffer.alloc(length);
  b.writeUInt32LE(n);
  return b;
}
function encrypt(bytes: Buffer, key: Buffer, iv: Buffer | null) {
  const data = Buffer.alloc(Math.ceil(bytes.length / 16) * 16);
  bytes.copy(data);
  const cipher = createCipheriv('aes-' + key.length * 8 + (iv ? '-cbc' : '-ecb'), key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}
function container(info: Buffer, pkg: Buffer) {
  const cfb = X.CFB.utils.cfb_new();
  X.CFB.utils.cfb_add(cfb, 'EncryptionInfo', info);
  X.CFB.utils.cfb_add(cfb, 'EncryptedPackage', pkg);
  return Buffer.from(X.CFB.write(cfb, { type: 'buffer' }));
}
const pass = '測試用🔒密碼';
function agileFixture(plain: Buffer, bits: number, algorithm: string, tamper = false) {
  const salt = randomBytes(16), dataSalt = randomBytes(16), secret = randomBytes(bits / 8);
  const verifier = randomBytes(16), spins = 101;
  let h = digest(algorithm, salt, Buffer.from(pass, 'utf16le'));
  for (let i = 0; i < spins; i++) h = digest(algorithm, le(i), h);
  const wrapped = (hex: string, value: Buffer) => {
    const k = Buffer.concat([digest(algorithm, h, Buffer.from(hex, 'hex')), Buffer.alloc(32, 0x36)]).subarray(0, bits / 8);
    return encrypt(value, k, salt).toString('base64');
  };
  const iv = (block: Buffer) => digest(algorithm, dataSalt, block).subarray(0, 16);
  const blocks = [le(plain.length, 8)];
  for (let pos = 0; pos < plain.length; pos += 4096) blocks.push(encrypt(plain.subarray(pos, pos + 4096), secret, iv(le(pos / 4096))));
  const pkg = Buffer.concat(blocks), macKey = randomBytes(h.length);
  const mac = createHmac(algorithm, macKey).update(pkg).digest();
  const protect = (hex: string, v: Buffer) => encrypt(v, secret, iv(Buffer.from(hex, 'hex'))).toString('base64');
  const params = 'saltSize="16" blockSize="16" cipherAlgorithm="AES" cipherChaining="ChainingModeCBC" keyBits="' + bits +
    '" hashSize="' + h.length + '" hashAlgorithm="' + algorithm + '"';
  const xml = '<encryption xmlns:p="http://schemas.microsoft.com/office/2006/keyEncryptor/password"><keyData ' + params +
    ' saltValue="' + dataSalt.toString('base64') + '"/><dataIntegrity encryptedHmacKey="' + protect('5fb2ad010cb9e1f6', macKey) +
    '" encryptedHmacValue="' + protect('a0677f02b22c8433', mac) + '"/><keyEncryptors><keyEncryptor><p:encryptedKey ' + params +
    ' saltValue="' + salt.toString('base64') + '" spinCount="' + spins + '" encryptedVerifierHashInput="' + wrapped('fea7d2763b4b9e79', verifier) +
    '" encryptedVerifierHashValue="' + wrapped('d7aa0f6d3061344e', digest(algorithm, verifier)) +
    '" encryptedKeyValue="' + wrapped('146e0be7abacd0d6', secret) + '"/></keyEncryptor></keyEncryptors></encryption>';
  if (tamper) pkg[8] ^= 1;
  return container(Buffer.concat([Buffer.from('0400040040000000', 'hex'), Buffer.from(xml)]), pkg);
}
test('encrypted 玉山 upload keeps raw bytes and passwords out of actions and audit; masked samples hide 第一 memos', async t => {
  const bytes = agileFixture(deposit('esun',esunRows),256,'SHA512');
  const parsed = readStatement(bytes,pass);
  const group = parseDeposits(parsed)[0];
  assert.deepEqual(group.failures,[]);
  assert.equal(group.rows[0].amount,1215000);
  assert.equal(group.rows[0].starred,true);
  assert.equal(group.rows[0].label,'ＡＴＭ跨行轉');
  assert.equal(maskStatement(parsed).dataRows,2);
  assert.match(maskStatement(parsed).output,/\*999·9\/99\/99/);
  const masked = maskStatement(readStatement(deposit('first',firstRows))).output;
  assert.doesNotMatch(masked,/合成姓名/);
  assert.match(masked,/\t○{8}\n/);
  assert.match(masked,/晶片金融卡轉帳存入/);
  const h = await harness(t,{ PM_MODULES_DIR:fileURLToPath(new URL('../modules/',import.meta.url)) });
  const { headers, device } = await enroll(h);
  const upload = (password?: string, auth:Record<string,string> = headers, origin = h.config.origin) => {
    const form = new FormData();
    form.set('file',new Blob([new Uint8Array(bytes)]),'private-name.xlsx');
    if (password) form.set('password',password);
    return h.app.request(h.config.origin+'/api/finance/preview',{method:'POST',headers:{Host:h.config.originHost,Origin:origin,...auth},body:form});
  };
  const counts = () => h.store.db.prepare('SELECT (SELECT count(*) FROM actions) a,(SELECT count(*) FROM audit) b').get();
  assert.equal((await upload(pass,{})).status,401);
  assert.equal((await upload(pass,{Authorization:'Bearer test'})).status,403);
  assert.equal((await upload(pass,headers,'https://other.invalid')).status,403);
  assert.equal((await (await upload(pass)).json()).code,'bank_locked');
  await loadStepUp(h,device,headers,'bank');
  const before = counts();
  assert.equal((await (await upload()).json()).code,'statement_password_required');
  assert.equal((await (await upload('wrong')).json()).code,'statement_password');
  const preview = await (await upload(pass)).json();
  assert.equal(preview.accounts[0].added,2);
  assert.deepEqual(counts(),before);
  const rows = preview.accounts[0].rows.map(({ref,kind}:{ref:string;kind:string}) => ({ ref,kind }));
  const receipt = await (await h.call('/api/actions','POST',{name:'finance.import',input:{token:preview.token,rows}},headers)).json();
  assert.equal(receipt.state,'succeeded');
  const audit = JSON.stringify(h.store.db.prepare('SELECT * FROM audit').all());
  const action = h.store.db.prepare('SELECT * FROM actions WHERE id=?').get(receipt.id)!;
  const payload = unseal(derive(h.store.key,'actions'),receipt.id,String(action.payload));
  assert.deepEqual(JSON.parse(payload)[1],{token:preview.token,rows});
  const undo = unseal(derive(h.store.key,'actions'),receipt.id+':undo',String(action.undo_data));
  assert.deepEqual(JSON.parse(unseal(derive(h.store.key,'actions'),receipt.id+':result',String(action.result))),{inserted:2});
  for (const secret of [pass,bytes.subarray(0,48).toString('base64'),'private-name.xlsx','私密留言','2345678901234']) {
    assert.ok(![payload,undo,audit,JSON.stringify(action)].some(s=>s.includes(secret)));
  }
});

function standardFixture(plain: Buffer) {
  const salt = randomBytes(16), verifier = randomBytes(16);
  let h = digest('sha1', salt, Buffer.from(pass, 'utf16le'));
  for (let i = 0; i < 50000; i++) h = digest('sha1', le(i), h);
  h = digest('sha1', h, le(0));
  const key = digest('sha1', Buffer.from(Array.from({ length: 64 }, (_, i) => 0x36 ^ (h[i] ?? 0)))).subarray(0, 16);
  const info = Buffer.concat([Buffer.from('04000200', 'hex'), le(0x24), le(32), le(0x24), le(0), le(0x660e),
    le(0x8004), le(128), le(24), le(0), le(0), le(16), salt, encrypt(verifier, key, null), le(20), encrypt(digest('sha1', verifier), key, null)]);
  return container(info, Buffer.concat([le(plain.length, 8), encrypt(plain, key, null)]));
}
test('decrypts Agile AES-128/256, SHA-1/512 and Standard Office packages and verifies passwords', () => {
  const plain = bank(esun, 7, 'xlsx');
  assert.ok(plain.length > 4096);
  const original = readStatement(plain);
  for (const bytes of [agileFixture(plain, 128, 'SHA512'), agileFixture(plain, 256, 'SHA1'), standardFixture(plain)]) {
    assert.throws(() => readStatement(bytes), { code: 'statement_password_required' });
    assert.throws(() => readStatement(bytes, '錯誤'), { code: 'statement_password' });
    assert.deepEqual(readStatement(bytes, pass), { ...original, encrypted: true });
  }
  assert.throws(() => readStatement(agileFixture(plain, 256, 'SHA512', true), pass), { code: 'statement_corrupt' });
});
test('local CLI writes only a BOM sample, preserves originals, refuses non-TTY credentials and overwrites only with force', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pm-statement-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args: string[]) => spawnSync(process.execPath, ['tools/mask-statement.ts', ...args], { encoding: 'utf8', input: pass });
  const file = join(dir, 'sample.xls'), second = join(dir, 'second.csv'), target = file + '.masked.txt';
  const wb = bank(esun, 7, 'xlsx');
  writeFileSync(file, wb);
  writeFileSync(second, '交易日期,摘要,存\n114/01/01,ATM,42');
  const firstRun = run(file, second);
  assert.equal(firstRun.status, 0, firstRun.stderr);
  assert.doesNotMatch(firstRun.stdout + firstRun.stderr, /林私名|ATM|SecretNote|123456|測試用/);
  assert.ok(readFileSync(target).subarray(0, 3).equals(Buffer.from('efbbbf', 'hex')));
  assert.ok(readFileSync(file).equals(wb));
  writeFileSync(target, 'existing');
  assert.match(run(file).stderr, /statement_exists/);
  assert.equal(readFileSync(target, 'utf8'), 'existing');
  assert.equal(run('--force', file).status, 0);
  const encrypted = join(dir, 'encrypted.xlsx');
  writeFileSync(encrypted, agileFixture(wb, 256, 'SHA512'));
  const denied = run(encrypted);
  assert.notEqual(denied.status, 0);
  for (const word of ['statement_terminal', '發生什麼事', '影響', '你的資料', '怎麼解決']) assert.ok(denied.stderr.includes(word));
  assert.doesNotMatch(denied.stdout + denied.stderr, /測試用/);
  assert.deepEqual(readdirSync(dir).sort(), [file, second, target, second + '.masked.txt', encrypted].map(p => p.slice(dir.length + 1)).sort());
});
test('hidden prompt handles backspace, three attempts and Ctrl+C, restoring input mode each time', { timeout: 20000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pm-password-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'encrypted.xlsx');
  writeFileSync(file, agileFixture(bank(esun, 7, 'xlsx'), 256, 'SHA512'));
  const tty = "Object.defineProperty(process.stdin,'isTTY',{value:true});process.stdin.isRaw=false;" +
    "process.stdin.setRawMode=function(on){this.isRaw=on;process.stderr.write(on?'[raw]':'[restored]');return this}";
  const run = (keys: string[]) => new Promise<{ status: number | null; log: string }>((done, fail) => {
    const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(tty), 'tools/mask-statement.ts', file]);
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let log = '', answered = 0;
    child.stdout.on('data', chunk => { log += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      log += chunk;
      if ((log.match(/\[raw\]/g)?.length ?? 0) > answered) {
        const input = keys[answered++];
        if (answered === keys.length) child.stdin.end(input);
        else child.stdin.write(input);
      }
    });
    child.on('error', fail);
    child.on('close', status => done({ status, log }));
  });
  for (const [keys, status] of [[['\x03'], 130], [['bad\r', 'bad\r', 'bad\r'], 1], [['bad\r', pass + 'x\x7f\r'], 0]] as const) {
    const result = await run([...keys]);
    assert.equal(result.status, status);
    assert.equal(result.log.match(/\[restored\]/g)?.length, keys.length);
    assert.ok(!result.log.includes(pass) && !result.log.includes('bad'));
    if (status !== 0) assert.deepEqual(readdirSync(dir), ['encrypted.xlsx']);
  }
});

test('release intake allows only top-level vendor tarballs', () => {
  const sha = 'c'.repeat(40), vendor = { path: 'vendor/', type: '5' };
  assert.equal(verifyRelease(fixtureRelease(sha, [vendor, { path: 'vendor/xlsx-0.20.3.tgz' }]), sha).sha, sha);
  for (const path of ['vendor/private.txt', 'vendor/nested/', 'vendor/script.ts', 'vendor/../escape.tgz']) {
    assert.throws(() => verifyRelease(fixtureRelease(sha, [vendor, { path, type: path.endsWith('/') ? '5' : '0' }]), sha));
  }
});
