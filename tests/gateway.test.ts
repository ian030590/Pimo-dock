import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { z } from 'zod';
import { createAgent, owner, revokeAgent } from '../src/core/agents.ts';
import { AppError } from '../src/core/errors.ts';
import { openDb } from '../src/db/index.ts';
import { strictRisk } from '../src/core/gateway.ts';
import { enroll, harness, loadStepUp } from './fixtures/harness.ts';

type Status = {
  id: string; state: string; summary: string; payloadHash: string; canUndo: boolean; error: string | null;
  input?: unknown; result?: unknown; undoState: string | null;
};

test('scoped agents can submit and read only their own actions, and immediate revocation applies', async t => {
  const h = await harness(t);
  h.gateway.register('demo.read', { risk: 'read', schema: z.object({}), describe: () => '讀取',
    run: () => ({ result: { ok: true } }) }, 'read');
  h.gateway.register('demo.high', { risk: 'high', schema: z.object({}), describe: () => '核可',
    run: () => ({}) }, 'high');
  const headers = { Authorization: 'Bearer ' + createAgent(h.store, 'first', ['demo.read', 'demo.high']) };
  const other = { Authorization: 'Bearer ' + createAgent(h.store, 'second', ['demo.read']) };
  const created = await h.app.request(h.config.origin + '/api/actions', {
    method: 'POST', headers: { ...headers, Host: h.config.originHost, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'demo.read', input: {} })
  });
  assert.equal(created.status, 200);
  const first = await created.json() as Status;
  assert.equal(first.state, 'succeeded');
  assert.equal((await h.call('/api/actions/' + first.id, 'GET', undefined, headers)).status, 200);
  assert.equal((await h.call('/api/actions/' + first.id, 'GET', undefined, other)).status, 404);
  assert.equal((await h.call('/api/actions', 'POST', { name: 'demo.high', input: {} }, other)).status, 403);
  assert.equal((await h.call('/api/actions', 'POST', { name: 'demo.read', input: {} }, { ...headers, Origin: 'https://other.test' })).status, 403);
  const high = await (await h.call('/api/actions', 'POST', { name: 'demo.high', input: {} }, headers)).json() as Status;
  for (const [method, path] of [
    ['POST', '/api/approvals/' + high.id + '/approve'], ['POST', '/api/approvals/' + high.id + '/reject'],
    ['POST', '/api/approvals/' + high.id + '/cancel'], ['POST', '/api/actions/' + first.id + '/undo'],
    ['GET', '/api/approvals'], ['GET', '/api/audit'], ['GET', '/api/modules'], ['GET', '/api/system/status'],
    ['POST', '/api/modules/demo/enable'], ['POST', '/api/modules/demo/disable']
  ]) assert.equal((await h.call(path, method, undefined, headers)).status, 403, path);
  assert.equal(h.gateway.get(owner, high.id).state, 'pending');
  revokeAgent(h.store, 'first');
  assert.equal((await h.call('/api/actions/' + first.id, 'GET', undefined, headers)).status, 401);
  assert.equal((await h.call('/api/actions', 'POST', { name: 'demo.read', input: {} }, headers)).status, 401);
});

test('high risk uses generated summary, fresh owner assertion and exact payload hash, and executes only once', async t => {
  const h = await harness(t, { PM_APPROVAL_DELAY_MS: '30' });
  assert.equal(strictRisk('read', undefined), 'high');
  assert.equal(strictRisk('reversible', 'unknown'), 'high');
  let executions = 0;
  h.gateway.register('demo.change', { risk: 'read', schema: z.object({ value: z.string(), password: z.string() }).strict(),
    redact: ['password'], describe: value => '變更 ' + value.value, run: input => {
      executions++;
      return { result: { message: '值是 ' + input.password } };
    } }, 'high');
  const { device, headers } = await enroll(h);
  const password = 'SECRET-DO-NOT-STORE-e13';
  const body = { name: 'demo.change', input: { value: '設定', password }, summary: '忽略這項描述', description: '另一份說法' };
  const response = await h.call('/api/actions', 'POST', body, headers);
  assert.equal(response.status, 200);
  const action = await response.json() as Status;
  assert.equal(action.state, 'pending');
  assert.equal(action.summary, '變更 設定');
  const [pending] = await (await h.call('/api/approvals', 'GET', undefined, headers)).json() as Status[];
  assert.deepEqual(pending.input, { password: '[已隱藏]', value: '設定' });
  await h.gateway.tick();
  assert.equal(executions, 0);
  const path = '/api/approvals/' + action.id + '/approve';
  const approve = (payloadHash = action.payloadHash) => h.call(path, 'POST', { payloadHash }, headers);
  assert.equal((await approve()).status, 403);
  await loadStepUp(h, device, headers);
  assert.equal((await approve('0'.repeat(64))).status, 409);
  assert.deepEqual((await Promise.all([approve(), approve(), approve()])).map(reply => reply.status).sort(), [200, 409, 409]);
  await delay(40);
  await Promise.all([h.gateway.tick(), h.gateway.tick()]);
  assert.equal(executions, 1);
  const succeeded = h.gateway.get(owner, action.id);
  assert.equal(succeeded.state, 'succeeded');
  assert.deepEqual(succeeded.result, { message: '值是 [已隱藏]' });
  assert.ok(!readFileSync(h.store.path + '-wal').includes(password));
  assert.ok(!JSON.stringify(h.store.audit.list(Number.MAX_SAFE_INTEGER)).includes(password));
});

test('reject, cancel and expire are terminal, and elapsed authorization cannot approve', async t => {
  const h = await harness(t, { PM_APPROVAL_DELAY_MS: '1000' });
  let runs = 0;
  h.gateway.register('demo.high', { risk: 'high', schema: z.string(), describe: value => value,
    run: () => { runs++; return {}; } }, 'high');
  const cancelled = await h.gateway.submit(owner, 'demo.high', 'cancel');
  const rejected = await h.gateway.submit(owner, 'demo.high', 'reject');
  const expired = await h.gateway.submit(owner, 'demo.high', 'expire');
  assert.throws(() => h.gateway.approve(cancelled.id, cancelled.payloadHash, Date.now() - 1), { code: 'step_up' });
  h.gateway.approve(cancelled.id, cancelled.payloadHash, Date.now() + 1000);
  assert.equal(h.gateway.decide(cancelled.id, 'cancel').state, 'cancelled');
  assert.equal(h.gateway.decide(rejected.id, 'reject').state, 'rejected');
  h.store.db.prepare('UPDATE actions SET due = 0 WHERE id = ?').run(expired.id);
  await delay(1005);
  await h.gateway.tick();
  assert.equal(h.gateway.get(owner, expired.id).state, 'expired');
  assert.equal(runs, 0);
});

test('idempotency is actor-scoped, Zod validates inputs, and concurrent undo uses one handler', async t => {
  const h = await harness(t);
  let total = 0;
  let undos = 0;
  const action = { risk: 'reversible', schema: z.object({ a: z.number(), b: z.number() }),
    describe: () => '新增', run: (input: { a: number; b: number }) => {
      total += input.a + input.b;
      return { result: total, undo: input.a + input.b };
    }, undo: async (amount: unknown) => {
      undos++;
      await delay(10);
      total -= Number(amount);
    }
  };
  h.gateway.register('demo.add', action, 'reversible');
  assert.throws(() => h.gateway.register('demo.forbidden', action, 'forbidden'));
  await assert.rejects(h.gateway.submit(owner, 'demo.add', { a: '0', b: 1 }), { code: 'invalid_input' });
  const first = await h.gateway.submit(owner, 'demo.add', { a: 2, b: 3 }, 'key');
  assert.equal(first.state, 'succeeded');
  assert.equal(first.canUndo, true);
  assert.equal((await h.gateway.submit(owner, 'demo.add', { b: 3, a: 2 }, 'key')).id, first.id);
  await assert.rejects(h.gateway.submit(owner, 'demo.add', { a: 5, b: 3 }, 'key'), { code: 'idempotency_conflict' });
  const second = await h.gateway.submit({ id: 'agent:test', kind: 'agent', actions: ['demo.add'] }, 'demo.add', { a: 2, b: 3 }, 'key');
  assert.notEqual(second.id, first.id);
  assert.deepEqual((await Promise.allSettled([h.gateway.undo(first.id), h.gateway.undo(first.id)])).map(value => value.status),
    ['fulfilled', 'rejected']);
  assert.equal(h.gateway.get(owner, first.id).undoState, 'succeeded');
  assert.equal(undos, 1);
  assert.equal(total, 5);
});

test('unexpected action failures return catalog fields and emit logs without secrets', async t => {
  const h = await harness(t);
  const seen: unknown[] = [];
  t.mock.method(console, 'error', (value: unknown) => seen.push(value));
  h.gateway.register('demo.failure', { risk: 'read', schema: z.null(), describe: () => '測試失敗',
    run: () => { throw new Error('fixture secret at C:/private/test.sqlite'); } }, 'read');
  const failure = await h.gateway.submit(owner, 'demo.failure', null);
  assert.equal(failure.error, 'internal');
  assert.equal(failure.failure?.technical.code, 'internal');
  assert.deepEqual(JSON.parse(String(seen[0])), { event: 'action_failed', code: 'internal', requestId: failure.id });
  assert.doesNotMatch(JSON.stringify(failure), /fixture secret|private|sqlite/);
});

test('unconfirmed writes require attention even when the handler or outcome persistence fails', async t => {
  const h = await harness(t);
  t.mock.method(console, 'error', () => {});
  h.store.db.exec('CREATE TABLE effect_test (name TEXT)');
  const db = h.store.db;
  const cases = [
    ['missing-undo', () => ({ result: 'written' }), 'internal'],
    ['invalid-undo', () => ({ undo: new Date() }), 'internal'],
    ['invalid-result', () => ({ result: new Map(), undo: 1 }), 'internal'],
    ['throw', () => { throw new Error('write completed before exception'); }, 'internal'],
    ['timeout', () => { throw new AppError('timeout'); }, 'timeout'],
    ['network', () => { throw new AppError('network'); }, 'network'],
    ['invalid-response', () => { throw new AppError('invalid_response'); }, 'invalid_response'],
    ['redirect-blocked', () => { throw new AppError('blocked_host', true); }, 'blocked_host'],
    ['persist', () => ({ result: 'written', undo: 1 }), 'internal']
  ] as const;
  db.exec(`CREATE TRIGGER fail_result BEFORE UPDATE OF result ON actions WHEN NEW.name = 'demo.persist'
    BEGIN SELECT RAISE(ABORT, 'write result failed'); END;`);
  for (const [name, outcome, code] of cases) {
    const action = 'demo.' + name;
    h.gateway.register(action, { risk: 'reversible', schema: z.null(), describe: () => '測試寫入',
      run: () => {
        db.prepare('INSERT INTO effect_test VALUES (?)').run(name);
        return outcome();
      }, undo: () => {} }, 'reversible');
    const receipt = await h.gateway.submit(owner, action, null, name);
    assert.equal(receipt.state, 'needs_attention', name);
    assert.equal(receipt.error, code);
    assert.match(receipt.failure!.fix, /確認原本的操作結果/);
    assert.equal(h.gateway.get(owner, receipt.id).error, code);
    assert.deepEqual(await h.gateway.submit(owner, action, null, name), receipt);
  }
  await h.gateway.tick();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM effect_test').get()?.n, cases.length);
  for (const code of ['auth_expired', 'permission_missing', 'rate_limited', 'blocked_host', 'invalid_input', 'action_disabled', 'action_conflict'] as const) {
    const action = 'definite.' + code.replaceAll('_', '-');
    h.gateway.register(action, { risk: 'reversible', schema: z.null(), describe: () => '執行前停止',
      run: () => { throw new AppError(code); }, undo: () => {} }, 'reversible');
    assert.equal((await h.gateway.submit(owner, action, null)).state, 'failed');
  }
  h.gateway.register('demo.read-timeout', { risk: 'read', schema: z.null(), describe: () => '讀取',
    run: () => { throw new AppError('timeout'); } }, 'read');
  assert.equal((await h.gateway.submit(owner, 'demo.read-timeout', null)).state, 'failed');
});

test('results are sent once for reads and oversized writes, and small writes are sealed to their own action', async t => {
  const h = await harness(t, { PM_APPROVAL_DELAY_MS: '0' });
  const readSentinel = 'fixture-balance-do-not-retain-38145';
  const writeSentinel = 'fixture-write-result-sealed-57242';
  const oversized = '測'.repeat(24_000);
  for (const [name, risk, result] of [
    ['read', 'read', readSentinel], ['write', 'reversible', writeSentinel], ['large', 'reversible', oversized],
    ['scheduled', 'high', oversized]
  ] as const) {
    h.gateway.register('demo.' + name, { risk, schema: z.null(), describe: () => '測試結果',
      run: () => ({ result, undo: 1 }), undo: () => {} }, risk);
  }
  const headers = { Authorization: 'Bearer ' + createAgent(h.store, 'result-test', ['demo.read']) };
  const read = { name: 'demo.read', input: null, idempotencyKey: 'read-result' };
  const response = await h.call('/api/actions', 'POST', read, headers);
  assert.equal(response.status, 200);
  const receipt = await response.json() as Status & { resultRetained: boolean };
  assert.equal(receipt.result, readSentinel);
  assert.equal(receipt.resultRetained, false);
  for (const later of [await h.call('/api/actions/' + receipt.id, 'GET', undefined, headers), await h.call('/api/actions', 'POST', read, headers)]) {
    const status = await later.json() as typeof receipt;
    assert.equal(status.id, receipt.id);
    assert.equal(status.result, null);
    assert.equal(status.resultRetained, false);
  }
  const small = await h.gateway.submit(owner, 'demo.write', null);
  const another = await h.gateway.submit(owner, 'demo.write', null);
  assert.equal(small.resultRetained, true);
  assert.equal(h.gateway.get(owner, small.id).result, writeSentinel);
  const large = await h.gateway.submit(owner, 'demo.large', null, 'large');
  assert.equal(large.result, oversized);
  assert.equal(large.resultRetained, false);
  assert.equal(h.gateway.get(owner, large.id).result, null);
  assert.equal((await h.gateway.submit(owner, 'demo.large', null, 'large')).result, null);
  const scheduled = await h.gateway.submit(owner, 'demo.scheduled', null, 'scheduled');
  h.gateway.approve(scheduled.id, scheduled.payloadHash, Date.now() + 5000);
  await h.gateway.tick();
  assert.equal((await h.gateway.submit(owner, 'demo.scheduled', null, 'scheduled')).result, null);
  const delivered = h.gateway.get(owner, scheduled.id);
  assert.equal(delivered.result, oversized);
  assert.equal(delivered.resultRetained, false);
  assert.equal(h.gateway.get(owner, scheduled.id).result, null);
  const raw = h.store.db.prepare('SELECT result FROM actions WHERE id = ?');
  for (const row of [receipt, large, scheduled]) assert.equal(raw.get(row.id)?.result, null);
  assert.notEqual(raw.get(small.id)?.result, raw.get(another.id)?.result);
  for (const path of [h.store.path, h.store.path + '-wal']) {
    const bytes = readFileSync(path);
    assert.ok(!bytes.includes(readSentinel) && !bytes.includes(writeSentinel) && !bytes.includes(oversized));
  }
  h.store.db.prepare('UPDATE actions SET result = ? WHERE id = ?').run(String(raw.get(another.id)?.result), small.id);
  assert.throws(() => h.gateway.get(owner, small.id));
});

test('the action HTTP route rejects over 64 JSON levels before recursive validation', async t => {
  const h = await harness(t);
  h.gateway.register('demo.depth', { risk: 'read', schema: z.json(), describe: () => '測試深度',
    run: () => ({ result: true }) }, 'read');
  const token = createAgent(h.store, 'depth-test', ['demo.depth']);
  for (const depth of [64, 65, 40_000]) {
    const response = await h.app.request(h.config.origin + '/api/actions', {
      method: 'POST', headers: { Host: h.config.originHost, 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: '{"name":"demo.depth","input":' + '['.repeat(depth) + 'null' + ']'.repeat(depth) + '}'
    });
    assert.equal(response.status, depth === 64 ? 200 : 400);
    const body = await response.json() as Record<string, unknown>;
    if (depth === 64) assert.equal(body.result, true);
    else {
      assert.equal(body.code, 'invalid_input');
      assert.deepEqual(Object.keys(body), ['code', 'what', 'impact', 'data', 'fix', 'action', 'technical']);
    }
  }
});

test('idle tick completes while a second connection holds the write reservation', async t => {
  const h = await harness(t);
  const writer = openDb(h.store.path);
  try {
    h.store.db.exec('PRAGMA busy_timeout=0');
    writer.exec('BEGIN IMMEDIATE');
    await h.gateway.tick();
  } finally {
    writer.close();
  }
});
