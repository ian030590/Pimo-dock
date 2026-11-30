import { createHash } from 'node:crypto';
import { closeSync, constants, readFileSync, fstatSync, openSync, readSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

export const releaseSha = /^[a-f0-9]{40}$/;
export const releaseDigest = /^[a-f0-9]{64}$/;
export const releaseLabel = (createdAt: string) => new Date(createdAt).toLocaleString('sv-SE', { timeZone: 'Asia/Taipei', hour12: false }).slice(0, 16);
export function olderThanLive(createdAt: string, manifest: string | URL) {
  let live;
  try { live = JSON.parse(readFileSync(manifest, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (typeof live.createdAt !== 'string' || !Number.isFinite(Date.parse(live.createdAt))) throw invalid();
  return Date.parse(createdAt) < Date.parse(live.createdAt);
}
export const compressedLimit = 25 * 1024 * 1024;
const archiveLimit = 100 * 1024 * 1024;
const roots = new Set(['package.json', 'package-lock.json', 'src', 'public', 'modules', 'deploy', 'vendor', 'PM_RELEASE.json']);
const utf8 = new TextDecoder('utf-8', { fatal: true });
const invalid = () => new Error('候選版本的封存檔或版本資料不符。請重新產生版本檔。');

export function readBounded(path: string, limit: number) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw invalid();
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (offset !== stat.size) throw invalid();
    return bytes.subarray(0, offset);
  } finally { closeSync(fd); }
}

export function archiveDigest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function commitTitle(value: string) {
  return Array.from(value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()).slice(0, 120).join('');
}

function field(buffer: Buffer) {
  const end = buffer.indexOf(0);
  if (end < 0) return utf8.decode(buffer);
  if (buffer.subarray(end).some(byte => byte !== 0)) throw invalid();
  return utf8.decode(buffer.subarray(0, end));
}

function octal(buffer: Buffer) {
  const digits = buffer.toString('ascii').replace(/[\0 ]+$/g, '').trimStart();
  if (!/^[0-7]+$/.test(digits) || buffer.some(byte => byte > 127)) throw invalid();
  return Number.parseInt(digits, 8);
}

export function verifyRelease(bytes: Buffer, sha: string) {
  if (!releaseSha.test(sha) || bytes.length > compressedLimit || bytes[0] !== 31 || bytes[1] !== 139) throw invalid();
  const tar = gunzipSync(bytes, { maxOutputLength: archiveLimit });
  const files = new Map<string, Buffer | null>();
  let cursor = 0;
  let ended = false;
  while (cursor + 512 <= tar.length) {
    const header = tar.subarray(cursor, cursor + 512);
    if (!header.some(Boolean)) {
      ended = tar.length - cursor >= 1024 && !tar.subarray(cursor).some(Boolean);
      break;
    }
    if (files.size >= 5000 || header.subarray(257, 265).toString('ascii') !== 'ustar\0' + '00') throw invalid();
    let sum = 0;
    for (let i = 0; i < header.length; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
    if (sum !== octal(header.subarray(148, 156))) throw invalid();
    const type = header[156];
    const directory = type === 53;
    if ((!directory && type !== 0 && type !== 48) || header.subarray(157, 257).some(Boolean)) throw invalid();
    const prefix = field(header.subarray(345, 500));
    const name = field(header.subarray(0, 100));
    const path = (prefix ? prefix + '/' + name : name).replace(directory ? /\/$/ : /$^/, '');
    const segments = path.split('/');
    if (segments[0] === 'vendor' && path !== 'vendor' &&
        (directory || segments.length !== 2 || !segments[1].endsWith('.tgz'))) throw invalid();
    if (!roots.has(segments[0]) || segments.some(part => !part || part === '.' || part === '..' || /[\\\p{Cc}\p{Cf}]/u.test(part)) ||
        files.has(path) || (segments[0].endsWith('.json') && (directory || segments.length !== 1)) ||
        (!segments[0].endsWith('.json') && segments.length === 1 && !directory)) throw invalid();
    const size = octal(header.subarray(124, 136));
    const start = cursor + 512;
    cursor = start + Math.ceil(size / 512) * 512;
    if (cursor > tar.length || (directory && size !== 0)) throw invalid();
    files.set(path, directory ? null : tar.subarray(start, start + size));
  }
  if (!ended || !files.get('src/server.ts') || !files.get('src/cli.ts') || !files.get('package-lock.json')) throw invalid();
  for (const path of files.keys()) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (files.get(parts.slice(0, i).join('/')) !== null) throw invalid();
    }
  }
  const metadata = files.get('PM_RELEASE.json');
  const pkg = files.get('package.json');
  if (!metadata || metadata.length > 4096 || !pkg || pkg.length > 65536) throw invalid();
  const manifest = JSON.parse(utf8.decode(metadata));
  const version: unknown = JSON.parse(utf8.decode(pkg)).version;
  if (manifest?.sha !== sha || typeof manifest.title !== 'string' ||
      typeof manifest.createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(manifest.createdAt) ||
      Number.isNaN(Date.parse(manifest.createdAt)) || typeof version !== 'string' ||
      !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.+-]+)?$/.test(version) || version.length > 64) throw invalid();
  return { sha, version: releaseLabel(manifest.createdAt), title: commitTitle(manifest.title), createdAt: manifest.createdAt, digest: archiveDigest(bytes) };
}
