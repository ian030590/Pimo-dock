import { legacyName } from '../core/legacy.ts';
import { createPrivateKey, sign } from 'node:crypto';
import { z } from 'zod';
import { sha256 } from '../db/index.ts';
import { AppError } from '../core/errors.ts';
import type { Vault } from '../core/vault.ts';
import { runConnector } from './runner.ts';
import type { RequestSpec } from './network.ts';

const tokenUrl = 'https://oauth2.googleapis.com/token';
const scope = 'https://www.googleapis.com/auth/calendar.events';
const reply = z.object({ status: z.int(), data: z.unknown() });
type Projection = { day: string; rev: number; summary: string; description: string; cleared: number };

function check(status: number) {
  if (status >= 200 && status < 300) return;
  if (status === 401) throw new AppError('auth_expired');
  if (status === 429) throw new AppError('rate_limited');
  if (status >= 500 || status === 412) throw new AppError('network');
  throw new AppError('permission_missing');
}

export function googleCalendar(vault: Vault, calendar: string, send: (spec: RequestSpec) => Promise<unknown> = runConnector) {
  let cached: { key: string; token: string; until: number } | undefined;
  async function request(url: string, method: string, headers: Record<string,string>, body?: string) {
    return reply.parse(await send({ url, hosts: [url === tokenUrl ? 'oauth2.googleapis.com' : 'www.googleapis.com'], google: true, method, headers, body, errors: {} }));
  }
  async function token() {
    const raw = vault.get('bible-google');
    if (!raw) throw new AppError('auth_expired');
    const key = sha256(raw);
    if (cached?.key === key && cached.until > Date.now()) return cached.token;
    cached = undefined;
    let assertion;
    try {
      const { client_email, private_key } = z.object({ client_email: z.email(), private_key: z.string() }).parse(JSON.parse(raw));
      const iat = Math.floor(Date.now()/1000);
      const jwt = [{ alg: 'RS256', typ: 'JWT' }, { iss: client_email, scope, aud: tokenUrl, iat, exp: iat+3600 }]
        .map(x => Buffer.from(JSON.stringify(x)).toString('base64url')).join('.');
      const pem = createPrivateKey(private_key);
      if (pem.asymmetricKeyType !== 'rsa') throw new Error();
      assertion = jwt + '.' + sign('RSA-SHA256', Buffer.from(jwt), pem).toString('base64url');
    } catch { throw new AppError('auth_expired'); }
    const r = await request(tokenUrl,'POST',{'Content-Type':'application/x-www-form-urlencoded'},
      new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString());
    if (r.status === 400) throw new AppError('auth_expired');
    check(r.status);
    const t = z.object({ access_token: z.string().regex(/^[\x21-\x7e]+$/), expires_in: z.int().positive() }).safeParse(r.data);
    if (!t.success) throw new AppError('invalid_response');
    cached = { key, token: t.data.access_token, until: Date.now() + (Math.min(3600,t.data.expires_in)-300)*1000 };
    return cached.token;
  }
  const base = 'https://www.googleapis.com/calendar/v3/calendars/' + encodeURIComponent(calendar) + '/events';
  return async (p: Projection, reconcile: boolean, authorize: () => void) => {
    const id = 'bible' + p.day.replaceAll('-','');
    const next = new Date(Date.parse(p.day)+86400000).toISOString().slice(0,10);
    const event = { summary: p.summary, description: p.description, start: { date:p.day }, end: { date:next },
      extendedProperties: { private: { pimo:'bible', rev:String(p.rev) } } };
    async function call(method: string, body?: unknown, etag?: string) {
      for (let i=0; ; i++) {
        authorize();
        const bearer = await token();
        authorize();
        const r = await request(method === 'POST' ? base : base + '/' + id, method,
          { Authorization:'Bearer '+bearer, 'Content-Type':'application/json', ...(etag && { 'If-Match':etag }) }, JSON.stringify(body));
        if (r.status !== 401) return r;
        cached = undefined;
        if (i) throw new AppError('auth_expired');
      }
    }
    async function update() {
      const r = await call('GET');
      if (r.status === 404) return false;
      check(r.status);
      const remote = z.object({ etag:z.string().min(1), extendedProperties:z.object({ private:z.record(z.string(),z.string()).optional() }).optional(),
        summary:z.string().optional(), description:z.string().optional(), start:z.object({date:z.string().optional()}).optional(),
        end:z.object({date:z.string().optional()}).optional() }).parse(r.data);
      const properties = remote.extendedProperties?.private;
      if (!properties || (properties.pimo !== 'bible' && properties[legacyName] !== 'bible')) throw new AppError('calendar_ownership');
      const legacy = Object.hasOwn(properties, legacyName);
      if (legacy || properties.rev !== String(p.rev) || remote.summary !== p.summary || remote.description !== p.description ||
          remote.start?.date !== p.day || remote.end?.date !== next) {
        const patch = legacy ? { ...event, extendedProperties: { private: { ...event.extendedProperties.private, [legacyName]: null } } } : event;
        check((await call('PATCH', patch, remote.etag)).status);
      }
      return true;
    }
    if ((reconcile || p.cleared) && (await update() || p.cleared)) return;
    const r = await call('POST',{ id,...event });
    if (r.status !== 409) check(r.status);
    else if (!await update()) throw new AppError('network');
  };
}
