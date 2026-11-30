import { createCipheriv, createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { z } from 'zod';
import type { Config } from '../config.ts';
import { validatedAddress } from '../connectors/network.ts';
import { runConnector } from '../connectors/runner.ts';
import { sha256 } from '../db/index.ts';
import { derive, seal, unseal } from './crypto.ts';
import { AppError, errorCode } from './errors.ts';
import type { Gateway } from './gateway.ts';
import type { Store } from './store.ts';

const subscription = z.object({ endpoint: z.url().max(4096), keys: z.strictObject({
  p256dh: z.base64url().length(87), auth: z.base64url().length(22)
}) });
export const reminderGrant = { id: 'bible-reminder', actor: 'module:bible', actions: ['system.push.send'],
  purpose: '每天 06:30 提醒讀聖經', destination: 'push:all-devices' };
const reminder = z.strictObject({ title: z.literal('該讀聖經了'), body: z.string().max(150), url: z.literal('/#bible') });

export const pushPayload = z.discriminatedUnion('title', [reminder, z.strictObject({
  title: z.literal('有待核可項目'), body: z.string().max(150), url: z.literal('/#approvals')
}), z.strictObject({
  title: z.enum(['Agent 需要你回覆', 'Agent 回覆了', 'Agent 已結束']), body: z.string().max(150),
  url: z.string().startsWith('/#agents/').refine(url => z.uuid().safeParse(url.slice(9)).success)
})]);

export function encryptPush(message: Buffer, receiver: Buffer, auth: Buffer, sender: ReturnType<typeof createECDH>, salt: Buffer = randomBytes(16)) {
  const pub = sender.getPublicKey();
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), receiver, pub]);
  const ikm = Buffer.from(hkdfSync('sha256', sender.computeSecret(receiver), auth, info, 32));
  const key = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12));
  if (message.length + 17 > 4096) throw new AppError('body_limit');
  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  return Buffer.concat([salt, Buffer.from([0, 0, 16, 0, pub.length]), pub, cipher.update(message),
    cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
}

export class Push {
  private store: Store;
  private config: Config;
  private key: Buffer;
  private sendRequest: typeof runConnector;
  constructor(store: Store, config: Config, gateway: Gateway, sendRequest = runConnector) {
    this.store = store;
    this.config = config;
    this.key = derive(store.key, 'push-devices');
    this.sendRequest = sendRequest;
    gateway.onPending = async name => {
      const labels: Record<string,string> = {
        'system.grant.enable': '啟用自動執行授權', 'system.deploy.activate': '上線新版本',
        'system.calendar.upsert': '同步讀經日曆',
        'system.push.test': '傳送測試提醒', 'system.push.send': '傳送讀經提醒'
      };
      const body = (labels[name] ?? name.slice(0,100)) + '，共 ' + gateway.pendingCount() + ' 項待核可';
      await Promise.allSettled(this.list().map(row => this.send(String(row.id), {
        title: '有待核可項目', url: '/#approvals', body
      })));
    };
    gateway.register('system.push.send', { schema: reminder, risk: 'high', describe: () => '傳送讀經提醒到所有提醒裝置',
      automationScope: () => reminderGrant.destination,
      run: async (message, actionId) => {
        const devices = this.list();
        const claim = store.db.prepare('INSERT OR IGNORE INTO push_attempts VALUES (?,?)');
        let failure;
        for (const row of devices) {
          const id = String(row.id);
          if (!claim.run(actionId,id).changes) continue;
          try { await this.send(id, message); }
          catch (err) { failure = errorCode(err); }
        }
        if (failure) throw new AppError(failure, devices.length > 1);
        return { result: { devices: devices.length } };
      }
    }, 'high');
    gateway.register('system.push.test', {
      schema: z.strictObject({ id: z.uuid() }), risk: 'high', describe: () => '傳送測試提醒到指定裝置',
      run: async ({ id }) => {
        await this.send(id, { title: '該讀聖經了', body: '這是此裝置的測試提醒。', url: '/#bible' });
        return {};
      }
    }, 'high');
  }
  private vapid() {
    const pem = this.store.vault.getOrCreate('system:push:vapid', () =>
      generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    return createPrivateKey(pem);
  }
  publicKey() {
    const { x, y } = this.vapid().export({ format: 'jwk' });
    return Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]).toString('base64url');
  }
  list() {
    return this.store.db.prepare('SELECT id,endpoint_hash,label,created,last_ok,last_error FROM push_devices ORDER BY created,id').all();
  }
  remove(id: string) {
    this.store.db.prepare('DELETE FROM push_devices WHERE id=?').run(id);
  }
  async subscribe(value: unknown, ua: string, resolve = (host: string) => lookup(host, { all: true })) {
    const parsed = subscription.safeParse(value);
    if (!parsed.success) throw new AppError('invalid_input');
    const sub = parsed.data, url = new URL(sub.endpoint);
    if (!this.config.origin.startsWith('https:')) throw new AppError('origin');
    try {
      await validatedAddress(url, { push: true, url: url.href, hosts: this.config.pushHosts, method: 'POST', headers: {}, errors: {} }, resolve);
    } catch (err) {
      if (err instanceof AppError && err.code === 'blocked_host') throw new AppError('push_host');
      throw new AppError('network');
    }
    const receiver = Buffer.from(sub.keys.p256dh, 'base64url');
    try {
      const probe = createECDH('prime256v1');
      probe.generateKeys();
      if (receiver[0] !== 4) throw new Error();
      probe.computeSecret(receiver);
    } catch { throw new AppError('invalid_input'); }
    const hash = sha256(url.href);
    const label = ['iPhone', 'iPad', 'Android', 'Windows', 'Mac', 'Linux'].find(label => ua.includes(label)) ?? '瀏覽器';
    const row = this.store.db.prepare(`INSERT INTO push_devices(id,endpoint_hash,sealed,label,created) VALUES (?,?,?,?,?)
      ON CONFLICT(endpoint_hash) DO UPDATE SET sealed=excluded.sealed,label=excluded.label RETURNING id`)
      .get(randomUUID(), hash, seal(this.key, hash, JSON.stringify(sub)), label, Date.now());
    return { id: String(row!.id) };
  }
  async send(id: string, message: z.infer<typeof pushPayload>) {
    const db = this.store.db;
    const row = db.prepare('SELECT sealed,endpoint_hash FROM push_devices WHERE id=?').get(id);
    if (!row) throw new AppError('not_found');
    const sealed = String(row.sealed);
    try {
      const sub = subscription.parse(JSON.parse(unseal(this.key, String(row.endpoint_hash), sealed)));
      const token = [ { typ: 'JWT', alg: 'ES256' }, { aud: new URL(sub.endpoint).origin, sub: this.config.origin,
        exp: Math.floor(Date.now() / 1000) + 12 * 3600 } ].map(v => Buffer.from(JSON.stringify(v)).toString('base64url')).join('.');
      const sig = sign('sha256', Buffer.from(token), { key: this.vapid(), dsaEncoding: 'ieee-p1363' }).toString('base64url');
      const sender = createECDH('prime256v1');
      sender.generateKeys();
      const body = encryptPush(Buffer.from(JSON.stringify(pushPayload.parse(message))), Buffer.from(sub.keys.p256dh, 'base64url'),
        Buffer.from(sub.keys.auth, 'base64url'), sender);
      const status = await this.sendRequest({ push: true, url: sub.endpoint, method: 'POST', hosts: this.config.pushHosts, errors: {},
        headers: { TTL: '14400', Urgency: 'high', Authorization: `vapid t=${token}.${sig}, k=${this.publicKey()}`,
          'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream' }, body: body.toString('base64') });
      if (status === 404 || status === 410) {
        db.prepare('DELETE FROM push_devices WHERE id=? AND sealed=?').run(id, sealed);
        throw new AppError('not_found');
      }
      db.prepare('UPDATE push_devices SET last_ok=?,last_error=NULL WHERE id=? AND sealed=?').run(Date.now(),id,sealed);
    } catch (err) {
      db.prepare('UPDATE push_devices SET last_error=? WHERE id=? AND sealed=?').run(errorCode(err),id,sealed);
      throw err;
    }
  }
}
