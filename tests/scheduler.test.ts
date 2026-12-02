import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { createAgent, owner, type ModuleActor } from '../src/core/agents.ts';
import { openRuntime } from '../src/core/runtime.ts';
import { reminderGrant } from '../src/core/push.ts';
import { Scheduler } from '../src/core/scheduler.ts';
import { enroll, fixtureModule, harness, workspace } from './fixtures/harness.ts';

test('Taipei schedules respect the late window, concurrent ticks, restarts and disabled modules', async t => {
  const w = workspace(t, { PM_MODULES_DIR: resolve('modules'), PM_APPROVAL_DELAY_MS: '0' });
  let rt = await openRuntime(w.config);
  t.after(() => rt.store.db.close());
  const fired = () => rt.store.db.prepare('SELECT day FROM m_bible_reminders ORDER BY day').all().map(r => r.day);
  const tick = (date: string) => rt.scheduler.tick(new Date(date + ':00+08:00'));
  await tick('2026-12-01T06:29');
  assert.deepEqual(fired(), []);
  const grant = await rt.gateway.submit(owner, 'system.grant.enable', reminderGrant);
  rt.gateway.approve(grant.id, grant.payloadHash, Date.now() + 10000);
  await rt.gateway.tick();
  const scheduler = new Scheduler(rt.modules, rt.gateway, () => new Date('2026-12-01T06:30:00+08:00'));
  await Promise.all([scheduler.tick(), scheduler.tick()]);
  rt.store.db.close();
  rt = await openRuntime(w.config);
  await tick('2026-12-01T07:30');
  await tick('2026-12-02T08:30');
  await tick('2026-12-03T08:31');
  await rt.gateway.submit(owner, 'system.module.disable', { id: 'bible' });
  await tick('2026-12-04T06:30');
  assert.deepEqual(fired(), ['2026-12-01', '2026-12-02']);
  const rows = rt.store.db.prepare("SELECT request_key FROM actions WHERE actor='module:bible' AND name='bible.remind' ORDER BY request_key").all();
  assert.deepEqual(rows.map(r => r.request_key), fired().map(d => 'schedule/bible.remind/' + d));
});

test('schedules may only target declared actions of the same module', async t => {
  const w = workspace(t);
  for (const [id, action] of [['sample', 'other.read'], ['other', 'other.undeclared']]) {
    fixtureModule(w.config.modulesDir, id, 'export const actions = {};', []);
    const file = join(w.config.modulesDir, id, 'module.json');
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...manifest, schedules: [{ action, at: '00:00', zone: 'Asia/Taipei', maxLateMinutes: 0 }] }));
  }
  const rt = await openRuntime(w.config);
  t.after(() => rt.store.db.close());
  assert.equal(rt.modules.schedules.size, 0);
  assert.deepEqual(rt.modules.list().map(row => Boolean(row.error)), [true, true]);
});

test('grants require owner approval and bind the actual actor, operation, destination and policy', async t => {
  const h = await harness(t, { PM_APPROVAL_DELAY_MS: '0' });
  const name = 'connector.example.upsert';
  const actor: ModuleActor = { kind: 'module', id: 'module:bible', actions: [] };
  let executions = 0;
  h.gateway.register(name, { risk: 'high', schema: z.string(), automationScope: destination => destination,
    describe: () => '更新', run: () => { executions++; return {}; } }, 'high');
  h.gateway.register('bible.local', { risk: 'read', schema: z.null(), describe: () => '查看', run: () => ({}) }, 'read');
  const use = (destination = '讀經', key?: string) => h.gateway.submit(actor, name, destination, key);
  const spec = { id: 'daily', purpose: '記錄讀經進度', actor: actor.id, actions: [name], destination: '讀經' };
  await assert.rejects(h.gateway.submit(actor, 'bible.local', null), { code: 'forbidden' });
  await assert.rejects(h.gateway.submit(actor, 'system.grant.enable', spec), { code: 'forbidden' });
  await assert.rejects(use(), { code: 'grant_missing' });
  const pending = await h.gateway.submit(owner, 'system.grant.enable', spec);
  assert.equal(pending.state, 'pending');
  assert.throws(() => h.gateway.approve(pending.id, pending.payloadHash, 0), { code: 'step_up' });
  h.gateway.approve(pending.id, pending.payloadHash, Date.now() + 10000);
  await h.gateway.tick();
  assert.equal(h.gateway.get(owner, pending.id).state, 'succeeded');
  await assert.rejects(use('其他'), { code: 'grant_missing' });
  assert.equal((await use('讀經', 'once')).state, 'succeeded');
  assert.ok(h.store.audit.list(Number.MAX_SAFE_INTEGER).some(e => e.actor === actor.id && String(e.summary).includes('授權 daily')));
  assert.equal((await h.gateway.submit(owner, name, '讀經')).state, 'pending');
  const headers = { Authorization: 'Bearer ' + createAgent(h.store, 'test', [name]) };
  const reply = await h.call('/api/actions', 'POST', { name, input: '讀經', actor }, headers);
  assert.equal((await reply.json()).state, 'pending');
  assert.equal(executions, 1);
  const disable = await h.gateway.submit(owner, 'system.grant.disable', { id: 'daily' });
  await assert.rejects(use('讀經', 'once'), { code: 'grant_missing' });
  await h.gateway.undo(disable.id);
  await assert.rejects(use(), { code: 'grant_missing' });
  const [enable] = h.gateway.listApprovals().filter(a => a.name === 'system.grant.enable');
  h.gateway.approve(enable.id, enable.payloadHash, Date.now() + 10000);
  await h.gateway.tick();
  h.store.db.prepare("UPDATE automation_grants SET purpose='其他用途'").run();
  await assert.rejects(use(), { code: 'grant_missing' });
  assert.equal(executions, 1);
});

test('connections controls disable immediately and submit the same scope for reapproval', async t => {
  const h = await harness(t, { PM_APPROVAL_DELAY_MS: '0' });
  const { headers } = await enroll(h);
  const api = async (path: string, body?: unknown) => {
    const response = await h.call(path, body ? 'POST' : 'GET', body, headers);
    assert.equal(response.status, 200);
    return response.json();
  };
  const name = 'system.example.notify';
  h.gateway.register(name, { risk: 'high', schema: z.null(), automationScope: () => '本機',
    describe: () => '提醒', run: () => ({}) }, 'high');
  const spec = { id: 'local', actor: 'module:bible', actions: [name], purpose: '讀經提醒', destination: '本機' };
  const pending = await api('/api/actions', { name: 'system.grant.enable', input: spec });
  h.gateway.approve(pending.id, pending.payloadHash, Date.now() + 10000);
  await h.gateway.tick();

  class Element {
    children: Element[] = [];
    dataset: Record<string, string> = {};
    hidden = false;
    textContent = '';
    attributes = new Map<string, string>();
    setAttribute = this.attributes.set.bind(this.attributes);
    append(...nodes: Element[]) { this.children.push(...nodes); }
    onclick!: () => Promise<void>;
  }
  const list = new Element(), empty = new Element(), location = { hash: '' };
  const source = readFileSync(resolve('public/app.js'), 'utf8');
  const render = runInNewContext('(' + source.match(/function updateGrants\([^]*?\n\}/)![0] + ')', {
    $: (id: string) => id === 'grant-list' ? list : empty, node: () => new Element(),
    text: (el: Element, value: string) => { el.textContent = value; }, timestamp: new Intl.DateTimeFormat(),
    command: (run: () => unknown) => run(), announce() {}, api, location,
    retryableAction: (name: string, input: unknown) => api('/api/actions', { name, input })
  });
  render([]);
  assert.equal(empty.hidden, false);
  const refresh = async () => render(await api('/api/read/system.grant.list'));
  await refresh();
  const button = list.children[0].children[2];
  assert.equal(button.attributes.get('aria-label'), '停用：讀經提醒');
  await button.onclick();
  await refresh();
  assert.equal(list.children[0].children[2], button);
  assert.equal(button.textContent, '申請重新啟用');
  await button.onclick();
  assert.equal(location.hash, '#approvals');
  assert.equal(h.gateway.listApprovals().length, 1);
  assert.equal((await api('/api/read/system.grant.list'))[0].enabled, false);
});

test('calendar ticks continue while literature is pending and after a network failure',async t=>{
  const h=await harness(t,{PM_MODULES_DIR:resolve('modules')});
  h.literature.configure({zotero:{userId:'123',apiKey:'Z'.repeat(24)}});
  const calendar=t.mock.method(h.calendar,'tick',async()=>{});
  const reply=Promise.withResolvers<unknown>();
  h.literature.transport.send=()=>reply.promise;
  await h.scheduler.tick(); await h.scheduler.tick();
  assert.equal(calendar.mock.callCount(),2);
  const joined=h.literature.sync();
  reply.resolve({status:503,version:null,wait:0,data:null});
  await assert.rejects(joined,{code:'network'});
  await h.scheduler.tick();
  assert.equal(calendar.mock.callCount(),3);
});

test('late ticks after Taipei midnight reuse the previous occurrence key', async t => {
  const h = await harness(t);
  h.modules.schedules.set('sample', [{action:'sample.daily',at:'23:58',zone:'Asia/Taipei',maxLateMinutes:5}]);
  t.mock.method(h.modules, 'enabled', () => true);
  const submit = t.mock.method(h.gateway, 'submit', async () => ({}));
  const scheduler = new Scheduler(h.modules, h.gateway);
  for (const time of ['2026-12-31T23:58','2027-01-01T00:03','2027-01-01T00:04']) await scheduler.tick(new Date(time+':00+08:00'));
  assert.deepEqual(submit.mock.calls.map(call=>call.arguments.slice(2)), Array(2).fill([{day:'2026-12-31'},'schedule/sample.daily/2026-12-31']));
});
