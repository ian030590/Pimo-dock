import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';

export function readKey(path: string, create: boolean): Buffer {
  if (create) {
    try {
      writeFileSync(path, randomBytes(32), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new Error('無法建立主金鑰。請確認金鑰所在的目錄已建立，且服務帳號有權寫入。');
      }
    }
  }
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    throw new Error('找不到或無法讀取主金鑰。請將原本的金鑰放回設定的位置，並確認服務帳號可以讀取。');
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size !== 32) throw new Error('主金鑰格式有誤。請找回原本的 32 位元組金鑰檔。');
    if (process.platform !== 'win32' && (info.mode & 0o077)) {
      throw new Error('主金鑰可被其他帳號讀取或修改。請把檔案權限改為 0600 後再啟動。');
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function derive(key: Buffer, purpose: string, namespace = 'pimo') {
  return Buffer.from(hkdfSync('sha256', key, '', `${namespace}/v1/${purpose}`, 32));
}

export function equal(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function seal(key: Buffer, aad: string, plaintext: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64url');
}

export function unseal(key: Buffer, aad: string, ciphertext: string) {
  const bytes = Buffer.from(ciphertext, 'base64url');
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(aad));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
}

export function token() {
  return randomBytes(32).toString('base64url');
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + Array.from(value, canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      throw new TypeError('JSON value required');
    }
    const record = value as Record<string, unknown>;
    return '{' + Object.keys(record).sort().map(key => JSON.stringify(key) + ':' + canonical(record[key])).join(',') + '}';
  }
  if (value === undefined || (typeof value === 'number' && !Number.isFinite(value))) throw new TypeError('JSON value required');
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError('JSON value required');
  return json;
}

export function withinJsonDepth(value: unknown, depth = 0): boolean {
  return value === null || typeof value !== 'object' ||
    (depth < 64 && Object.values(value).every(child => withinJsonDepth(child, depth + 1)));
}
