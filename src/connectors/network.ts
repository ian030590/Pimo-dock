import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { AppError } from '../core/errors.ts';
import type { ErrorCode } from '../core/errors.ts';

const denied4 = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3], ['168.63.129.16', 32]
] as const) denied4.addSubnet(ip, bits);
const denied6 = new BlockList();
for (const [ip, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  denied6.addSubnet(ip, bits, 'ipv6');
}
const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
const tailnet = new BlockList();
tailnet.addSubnet('100.64.0.0', 10);
tailnet.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');
const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8);
loopback.addAddress('::1', 'ipv6');

type Address = { address: string; family: number };
type Resolve = (host: string) => Promise<Address[]>;
export type RequestSpec = {
  url: string; hosts: string[]; tailnetHost?: string; method: string;
  headers: Record<string, string>; body?: string; errors: Record<string, ErrorCode>;
  jpeg?: 'upload' | 'download';
  binary?: 'download';
  zotero?: true;
  google?: true;
  push?: true;
  test?: { loopback: true; ca: string; timeoutMs?: number };
};
type Response = { status: number; location?: string; version?: number|null; wait?: number; body: string };

export function allowedAddress(address: string, allowTailnet: boolean, allowLoopback = false) {
  const family = isIP(address);
  if (!family || address.includes('%')) return false;
  if (address === '100.100.100.100' || address === '100.100.100.200') return false;
  const type = family === 4 ? 'ipv4' : 'ipv6';
  if (allowLoopback && loopback.check(address, type)) return true;
  if (allowTailnet && tailnet.check(address, type)) {
    return family === 4 || /^fd7a:/i.test(address);
  }
  return family === 4 ? !denied4.check(address) : global6.check(address, 'ipv6') && !denied6.check(address, 'ipv6');
}

export async function validatedAddress(url: URL, spec: RequestSpec, resolve: Resolve) {
  if (url.protocol !== 'https:' || (spec.push && url.port && !spec.test) || url.username || url.password || url.hash || !spec.hosts.includes(url.hostname)) {
    throw new AppError('blocked_host');
  }
  const records = await resolve(url.hostname);
  if (!records.length) throw new AppError('network');
  if (records.some(({ address, family }) => family !== isIP(address) ||
      !allowedAddress(address, url.hostname === spec.tailnetHost, spec.test?.loopback))) throw new AppError('blocked_host');
  return records[0];
}

const responseLimit = 5 * 1024 * 1024;
const redirects = new Set([301, 302, 303, 307, 308]);

function pinned(url: URL, address: Address, spec: RequestSpec, signal: AbortSignal, credentials: boolean): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: spec.method, headers: credentials ? spec.headers : {}, signal, agent: false,
      family: address.family, ca: spec.test?.ca,
      lookup: (_host, options, callback) => {
        if (options.all) callback(null, [address]);
        else callback(null, address.address, address.family);
      }
    }, res => {
      const status = res.statusCode ?? 0;
      const limit = spec.binary === 'download' ? 50 * 1024 * 1024 : responseLimit;
      const seconds = (value: unknown) => typeof value === 'string' && /^\d+$/.test(value) ? Math.min(86400, Number(value)) : 0;
      const raw = res.headers['last-modified-version'];
      const metadata = spec.zotero ? {
        version: typeof raw === 'string' && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null,
        wait: Math.max(seconds(res.headers.backoff), seconds(res.headers['retry-after']))
      } : {};
      if (spec.zotero && status === 304 && raw !== undefined && metadata.version === null) {
        reject(new AppError('invalid_response'));
        res.destroy();
        return;
      }
      const location = res.headers.location;
      if (redirects.has(status) || status < 200 || status >= 300) {
        resolve({ status, ...metadata, location, body: '' });
        res.destroy();
        return;
      }
      if ((spec.jpeg === 'download' && res.headers['content-type']?.split(';')[0] !== 'image/jpeg') || Number(res.headers['content-length'] ?? 0) > limit ||
          (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')) {
        reject(new AppError('invalid_response'));
        res.destroy();
        return;
      }
      let length = 0;
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > limit) {
          reject(new AppError('invalid_response'));
          res.destroy();
        } else chunks.push(chunk);
      });
      res.once('end', () => resolve({ status, ...metadata, body: Buffer.concat(chunks).toString(spec.jpeg === 'download' || spec.binary === 'download' ? 'base64' : 'utf8') }));
      res.once('error', reject);
      res.once('aborted', () => reject(new AppError('network')));
    });
    req.once('error', reject);
    req.end((spec.push || spec.jpeg === 'upload') && spec.body ? Buffer.from(spec.body, 'base64') : spec.body);
  });
}

const httpErrors: Record<string, ErrorCode> = { '401': 'auth_expired', '403': 'permission_missing', '429': 'rate_limited' };

export function requestTimeoutMs(spec: RequestSpec) {
  return spec.test?.timeoutMs ?? (spec.binary === 'download' ? 120_000 : 15_000);
}

export async function executeRequest(spec: RequestSpec, resolve: Resolve = host => lookup(host, { all: true })) {
  if (spec.binary && (spec.method !== 'GET' || spec.body !== undefined || spec.google || spec.push || spec.jpeg)) {
    throw new AppError('invalid_input');
  }
  if (spec.jpeg === 'upload' && (spec.method !== 'POST' || spec.headers['content-type'] !== 'image/jpeg' ||
      !spec.body || spec.body.length > 4 * Math.ceil(responseLimit / 3) || Buffer.byteLength(spec.body, 'base64') > responseLimit)) {
    throw new AppError('invalid_input');
  }
  const signal = AbortSignal.timeout(requestTimeoutMs(spec));
  let redirected = false;
  try {
    let url = new URL(spec.url);
    if (spec.zotero) {
      if (url.hostname !== 'api.zotero.org' || (url.port && !spec.test)) throw new AppError('blocked_host');
      if (spec.method !== 'GET' || spec.body !== undefined || spec.jpeg || spec.google || spec.binary || spec.push) throw new AppError('invalid_input');
    }
    const origin = url.origin;
    let credentials = true;
    for (let hops = 0; ; hops++) {
      signal.throwIfAborted();
      const address = await validatedAddress(url, spec, resolve);
      const response = await pinned(url, address, spec, signal, credentials);
      if ((spec.jpeg || spec.binary || spec.zotero) && redirects.has(response.status)) throw new AppError('blocked_host');
      if (spec.zotero) {
        const { status, version, wait, body } = response;
        try { return { status, version, wait, data: body ? JSON.parse(body) as unknown : null }; }
        catch { throw new AppError('invalid_response'); }
      }
      if (spec.google) {
        if (redirects.has(response.status)) throw new AppError('blocked_host');
        return { status: response.status, data: response.body ? JSON.parse(response.body) as unknown : null };
      }
      if (spec.push) {
        if (redirects.has(response.status)) throw new AppError('blocked_host');
        if (response.status === 404 || response.status === 410 || (response.status >= 200 && response.status < 300)) return response.status;
      }
      if (redirects.has(response.status)) {
        redirected = true;
        if (hops === 3 || !response.location) throw new AppError('invalid_response');
        const next = new URL(response.location, url);
        if (spec.method !== 'GET' && (!credentials || next.origin !== origin || ![307, 308].includes(response.status))) {
          throw new AppError('blocked_host');
        }
        credentials &&= next.origin === origin;
        url = next;
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        const status = String(response.status);
        throw new AppError(spec.errors[status] ?? httpErrors[status] ?? 'invalid_response',
          spec.method !== 'GET' && !Object.hasOwn(httpErrors, status));
      }
      if (spec.jpeg === 'download' || spec.binary === 'download') return response.body;
      if (response.status === 204) return null;
      try {
        return JSON.parse(response.body) as unknown;
      } catch {
        throw new AppError('invalid_response');
      }
    }
  } catch (error) {
    if (signal.aborted) throw new AppError('timeout');
    if (error instanceof AppError) {
      if (redirected && spec.method !== 'GET') throw new AppError(error.code, true);
      throw error;
    }
    throw new AppError('network');
  }
}
