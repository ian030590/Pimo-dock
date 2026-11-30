import { certificate } from './fixtures/tls.ts';
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { runConnector } from '../src/connectors/runner.ts';
import type { RequestSpec } from '../src/connectors/network.ts';
import { owner } from '../src/core/agents.ts';
import { Gateway } from '../src/core/gateway.ts';
import { encryptPush, Push, pushPayload, reminderGrant } from '../src/core/push.ts';
import { enroll, harness } from './fixtures/harness.ts';

const decode = (s: string) => Buffer.from(s, 'base64url');
test('RFC 8291 Appendix A complete encrypted record', () => {
  const sender = createECDH('prime256v1');
  sender.setPrivateKey(decode('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'));
  const ciphertext = encryptPush(Buffer.from('When I grow up, I want to be a watermelon'),
    decode('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'),
    decode('BTBZMqHH6r4Tts7J_aSIgg'), sender, decode('DGv6ra1nlYgDCS1FRnbzlw'));
  assert.equal(ciphertext.toString('base64url'),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});

const env = { PM_ORIGIN: 'https://pm.example', PM_PUSH_HOSTS: 'push.example', PM_MODULES_DIR: resolve('modules'), PM_APPROVAL_DELAY_MS: '0' };
const publicDNS = async () => [{ address: '8.8.8.8', family: 4 }];
const message = { title: '該讀聖經了', body: '第 1 天 · 創世記 1–4', url: '/#bible' } as const;
function device(path: string) {
  const key = createECDH('prime256v1');
  const pub = key.generateKeys(), auth = randomBytes(16);
  return { sub: { endpoint: 'https://push.example/' + path, keys: { p256dh: pub.toString('base64url'), auth: auth.toString('base64url') } },
    decrypt(data: Buffer) {
      assert.equal(data.readUInt32BE(16), 4096);
      assert.equal(data[20], 65);
      const sender = data.subarray(21, 86);
      const ikm = Buffer.from(hkdfSync('sha256', key.computeSecret(sender), auth, Buffer.concat([Buffer.from('WebPush: info\0'), pub, sender]), 32));
      const derive = (name: string, len: number) => Buffer.from(hkdfSync('sha256', ikm, data.subarray(0, 16), 'Content-Encoding: ' + name + '\0', len));
      const cipher = createDecipheriv('aes-128-gcm', derive('aes128gcm', 16), derive('nonce', 12));
      cipher.setAuthTag(data.subarray(-16));
      const plain = Buffer.concat([cipher.update(data.subarray(86,-16)), cipher.final()]);
      assert.equal(plain.at(-1), 2);
      return JSON.parse(plain.subarray(0,-1).toString());
    } };
}

test('owner controls enforce session, origin, provider allowlist and private-address checks', async t => {
  const h = await harness(t, env), { headers } = await enroll(h), { sub } = device('one');
  assert.equal((await h.call('/api/push/settings')).status, 401);
  assert.equal((await h.call('/api/push/settings', 'GET', undefined, headers)).status, 200);
  assert.equal((await h.call('/api/push/remove', 'POST', {}, { ...headers, Origin: 'https://other.example' })).status, 403);
  for (const endpoint of ['http://push.example/x','https://push.example:801/x','https://push.example.evil.test/x','https://127.0.0.1/x']) {
    const response = await h.call('/api/push/subscribe','POST',{ ...sub, endpoint },headers);
    assert.equal((await response.json()).code,'push_host');
  }
  await assert.rejects(h.push.subscribe(sub, '', async () => [{ address: '10.0.0.1', family: 4 }]), { code: 'push_host' });
});

test('device encryption, persistent VAPID signature, isolation and retirement on 404/410', async t => {
  const h = await harness(t, env);
  let captured!: RequestSpec, status = 201;
  const push = new Push(h.store,h.config,new Gateway(h.store,0),async spec => { captured = spec; return status; });
  const first = device('one'), second = device('two');
  const a = await push.subscribe(first.sub, 'iPhone', publicDNS), b = await push.subscribe(second.sub, 'Mac', publicDNS);
  assert.deepEqual(await push.subscribe(first.sub, 'iPhone', publicDNS), a);
  await push.send(a.id, message);
  const cipher = Buffer.from(captured.body!, 'base64');
  assert.deepEqual(first.decrypt(cipher), message);
  assert.throws(() => second.decrypt(cipher));
  const [,token,raw] = /^vapid t=([^,]+), k=(.+)$/.exec(captured.headers.Authorization)!;
  assert.equal(raw,h.push.publicKey());
  const pub = decode(raw);
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1,33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
  const [header, claims, sig] = token.split('.');
  assert.equal(verify('sha256', Buffer.from(header + '.' + claims), { key, dsaEncoding: 'ieee-p1363' }, decode(sig)), true);
  const { aud, sub, exp } = JSON.parse(decode(claims).toString());
  assert.equal(aud, 'https://push.example');
  assert.equal(sub,env.PM_ORIGIN);
  assert.ok(exp > Date.now()/1000 && exp <= Date.now()/1000 + 43200);
  for (const [id,code] of [[a.id,404],[b.id,410]] as const) {
    status = code;
    await assert.rejects(push.send(id,message), { code: 'not_found' });
    assert.deepEqual(push.list().map(row => row.id), code === 404 ? [b.id] : []);
  }
});

test('local TLS receiver decrypts binary worker POST and accepts empty 201', async t => {
  const h = await harness(t, env), receiver = device('one');
  const {cert,key}=certificate(h.root);
  let received: Buffer | undefined;
  const server = createServer({ cert, key }, async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = Buffer.concat(chunks);
    res.writeHead(201).end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise<void>(done => server.close(() => done())));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const push = new Push(h.store,h.config,new Gateway(h.store,0),spec => runConnector({ ...spec,
    url: 'https://127.0.0.1:' + addr.port, hosts: ['127.0.0.1'], test: { loopback: true, ca: cert } }));
  const { id } = await push.subscribe(receiver.sub,'Mac',publicDNS);
  await push.send(id,message);
  assert.deepEqual(receiver.decrypt(received!),message);
});

test('a newly pending action sends one strict system notification despite transport failure', async t => {
  const h = await harness(t,env);
  const { id } = await h.push.subscribe(device('approval').sub, 'Mac', publicDNS);
  const send = t.mock.method(h.push,'send', async () => { throw new Error('offline'); });
  const result = await h.gateway.submit(owner,'system.push.test',{id},'request');
  const replay = await h.gateway.submit(owner,'system.push.test',{id},'request');
  assert.equal(result.state,'pending');
  assert.equal(replay.id,result.id);
  const notification = {title:'有待核可項目',body:'傳送測試提醒，共 1 項待核可',url:'/#approvals'};
  assert.deepEqual(send.mock.calls.map(call => call.arguments),[[id,notification]]);
  assert.ok(pushPayload.safeParse(notification).success);
  for (const change of [{title:'其他'}, {url:'/#bible'}, {body:'字'.repeat(151)}, {extra:true}]) {
    assert.equal(pushPayload.safeParse({...notification,...change}).success,false);
  }
  await assert.rejects(h.gateway.submit(owner,'system.push.send',notification),{code:'invalid_input'});
});

test('daily reminder records missing grant and sends the passage once after approval', async t => {
  const h = await harness(t,env);
  const { id } = await h.push.subscribe(device('one').sub, 'Mac', publicDNS);
  const send = t.mock.method(h.push,'send', async () => {});
  const tick = (date: string) => h.scheduler.tick(new Date(date + 'T06:30:00+08:00'));
  await tick('2026-11-26');
  await tick('2026-11-26');
  assert.equal(send.mock.callCount(),0);
  assert.equal(h.store.db.prepare("SELECT error FROM actions WHERE name='bible.remind'").get()?.error,'grant_missing');
  const grant = await h.gateway.submit(owner,'system.grant.enable',reminderGrant);
  assert.equal(send.mock.callCount(),1);
  send.mock.resetCalls();
  h.gateway.approve(grant.id,grant.payloadHash,Date.now()+10000);
  await h.gateway.tick();
  await Promise.all([tick('2026-11-27'),tick('2026-11-27')]);
  await tick('2026-11-27');
  assert.deepEqual(send.mock.calls.map(call => call.arguments), [[id,{ ...message, body: '第 2 天 · 創世記 5–7' }]]);
});

test('reminder row handles permission, grant approval, device test and unsubscribe', async t => {
  const h = await harness(t,env), { headers } = await enroll(h);
  t.mock.method(h.push,'send', async () => {});
  const sub = device('browser').sub;
  let subscribed = false;
  const subscription = { ...sub, toJSON: () => sub, unsubscribe() { subscribed = false; } };
  const registration = { pushManager: {
    getSubscription: async () => subscribed ? subscription : null,
    subscribe: async () => { subscribed = true; return subscription; }
  } };
  const navigator = { userAgent: 'Mac', standalone: true, serviceWorker: {
    ready: Promise.resolve(registration), register: async (path: string) => assert.equal(path,'/sw.js'), getRegistration: async () => registration
  } };
  const notification = { permission: 'default', requestPermission: async () => notification.permission };
  const source = readFileSync(resolve('public/bible.page.js'),'utf8');
  const setup = runInNewContext('(' + source.match(/function setupReminder\([^]*?\n\}/)![0] + ')', {
    navigator, window: { PushManager: {}, Notification: notification }, Notification: notification, TextEncoder, crypto, atob
  });
  class Control { hidden = false; textContent = ''; onclick!: () => Promise<void>; }
  const controls = new Map<string, Control>();
  const get = (id: string) => { if (!controls.has(id)) controls.set(id,new Control()); return controls.get(id)!; };
  const api = async (path: string, body?: unknown) => {
    if (path === '/api/push/subscribe') return h.push.subscribe(body,'Mac',publicDNS);
    const response = await h.call(path,body ? 'POST' : 'GET',body,headers);
    assert.equal(response.status,200);
    return response.json();
  };
  const row = setup(get,api,(run: () => unknown) => run());
  const refresh = async () => row.render(await row.read());
  await refresh();
  assert.equal(get('push-state').textContent,'未開啟');
  notification.permission = 'denied';
  await get('enable').onclick();
  assert.match(get('push-hint').textContent,/網站設定允許通知/);
  notification.permission = 'granted';
  await get('enable').onclick();
  await refresh();
  assert.equal(get('push-state').textContent,'需要授權');
  await get('enable').onclick();
  assert.equal(h.gateway.listApprovals().length,1);
  const [grant] = h.gateway.listApprovals();
  h.gateway.approve(grant.id,grant.payloadHash,Date.now()+10000);
  await h.gateway.tick();
  await refresh();
  assert.equal(get('push-state').textContent,'已開啟於此裝置');
  await get('test').onclick();
  const [pending] = h.gateway.listApprovals();
  assert.equal(pending.name,'system.push.test');
  assert.equal(pending.risk,'high');
  await get('disable').onclick();
  await refresh();
  assert.equal(subscribed,false);
  assert.deepEqual(h.push.list(),[]);
  navigator.userAgent = 'iPhone';
  navigator.standalone = false;
  const ios = setup(get,api,(run: () => unknown) => run());
  ios.render(await ios.read());
  assert.equal(get('push-hint').textContent,'iPhone 需先加入主畫面才能收到提醒');
});

test('service worker routes reminders and approvals only to their local pages', async () => {
  const handlers = new Map();
  const calls: unknown[] = [];
  const win = { url: 'https://pm.example/', navigate: async (url: string) => {
    calls.push(url); return { focus: () => calls.push('focus') };
  } };
  const windows = [win];
  const self = { addEventListener: handlers.set.bind(handlers), location: { origin: env.PM_ORIGIN },
    registration: { getNotifications: async ({tag}: {tag:string}) => [{close:() => calls.push('clear '+tag)}],
      showNotification: (...args: unknown[]) => calls.push(args) },
    clients: { matchAll: async () => windows, openWindow: (url: string) => calls.push(url) } };
  runInNewContext(readFileSync(resolve('public/sw.js'),'utf8'), { self, URL });
  let done;
  const waitUntil = (task: Promise<unknown>) => { done = task; };
  handlers.get('push')({ data: { json: () => message }, waitUntil });
  await done;
  const [title,options] = JSON.parse(JSON.stringify(calls.shift()));
  assert.equal(title,message.title);
  assert.equal(options.body,message.body);
  assert.match(options.tag,/^bible-\d{4}-\d{2}-\d{2}$/);
  assert.equal(options.icon,'/icon-192.png');
  assert.equal(options.data.url,message.url);
  const event = { notification: { data: options.data, close: () => calls.push('close') }, waitUntil };
  handlers.get('notificationclick')(event);
  await done;
  windows.pop();
  handlers.get('push')({data:{json:() => ({title:'有待核可項目',body:'啟用自動執行授權，共 1 項待核可',url:'/#approvals'})},waitUntil});
  await done;
  const [,approvalOptions] = JSON.parse(JSON.stringify(calls.pop()));
  assert.equal(approvalOptions.tag,'approvals');
  event.notification.data = approvalOptions.data;
  handlers.get('notificationclick')(event);
  await done;
  event.notification.data.url = 'https://other.example/#approvals';
  handlers.get('notificationclick')(event);
  assert.deepEqual(calls,['close','/#bible','focus','clear approvals','close','/#approvals','close']);
});

test('connections device control removes only the selected subscription', async t => {
  const h = await harness(t,env), { headers } = await enroll(h);
  const first = await h.push.subscribe(device('first').sub,'iPhone',publicDNS);
  const second = await h.push.subscribe(device('second').sub,'Mac',publicDNS);
  class Element {
    children: Element[] = [];
    dataset: Record<string,string> = {};
    textContent = '';
    hidden = false;
    onclick!: () => Promise<void>;
    append(...items: Element[]) { this.children.push(...items); }
    setAttribute() {}
  }
  const list = new Element(), empty = new Element();
  const source = readFileSync(resolve('public/app.js'),'utf8');
  const render = runInNewContext('(' + source.match(/function updatePushDevices\([^]*?\n\}/)![0] + ')', {
    $: (key: string) => key === 'push-list' ? list : empty, node: () => new Element(), timestamp: new Intl.DateTimeFormat(),
    text: (el: Element, value: string) => { el.textContent = value; }, command: (run: () => unknown) => run(), announce() {},
    api: async (path: string, body: unknown) => assert.equal((await h.call(path,'POST',body,headers)).status,200)
  });
  render([]);
  assert.equal(empty.hidden,false);
  render(h.push.list());
  const row = list.children.find(li => li.dataset.id === first.id)!;
  assert.equal(row.children[0].textContent,'iPhone');
  assert.match(row.children[1].textContent,/建立於/);
  await row.children[2].onclick();
  assert.deepEqual(h.push.list().map(r => r.id),[second.id]);
});
