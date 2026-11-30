import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { createAgent } from '../src/core/agents.ts';
import { sha256 } from '../src/db/index.ts';
import { enroll, harness, loadStepUp } from './fixtures/harness.ts';
import type { AssertionOptions, RegistrationOptions } from './fixtures/harness.ts';
import { SoftwareAuthenticator } from './fixtures/webauthn.ts';

test('all protected resources deny unauthenticated access with the error catalog', async t => {
  const h = await harness(t);
  for (const [method, path] of [
    ['GET', '/api/system/status'], ['GET', '/api/modules'], ['GET', '/api/approvals'], ['GET', '/api/audit'],
    ['POST', '/api/actions'], ['POST', '/api/modules/notes/enable'], ['POST', '/api/modules/notes/disable'],
    ['GET', '/api/actions/some-id'], ['POST', '/api/actions/some-id/undo'],
    ['POST', '/api/approvals/some-id/approve'], ['POST', '/api/approvals/some-id/reject'],
    ['POST', '/api/approvals/some-id/cancel'], ['POST', '/api/auth/logout'],
    ['POST', '/api/auth/step-up/options'], ['POST', '/api/auth/step-up/verify'], ['GET', '/api/auth/passkeys'],
    ['POST', '/api/auth/bank/options'], ['POST', '/api/auth/bank/verify'],
    ['POST', '/api/auth/device-token'], ['DELETE', '/api/auth/passkeys/fixture']
  ]) {
    const reply = await h.call(path, method);
    assert.equal(reply.status, 401, path);
    const body = await reply.json() as { code: string; technical: { requestId: string } };
    assert.deepEqual(Object.keys(body), ['code', 'what', 'impact', 'data', 'fix', 'action', 'technical']);
    assert.equal(body.code, 'unauthorized');
    assert.match(body.technical.requestId, /^[a-f0-9-]{36}$/);
  }
  assert.deepEqual(await (await h.call('/healthz')).json(), { ok: true });
  const page = await h.call('/setup');
  assert.match(await page.text(), /通行密鑰/);
  assert.match(page.headers.get('content-security-policy')!, /default-src 'none'/);
  assert.equal((await h.call('/setup.js')).status, 200);
});

test('passkey login opens the home page and enrollment keeps recovery codes on screen', async t => {
  const h = await harness(t);
  const script = await (await h.call('/setup.js')).text();
  const login = script.match(/^onSubmit\(login, async \(\) => \{[^]*?^\}\);/m)?.[0];
  const register = script.match(/^async function register\(token\) \{[^]*?^\}/m)?.[0];
  assert.ok(login && register);
  assert.match(login, /await post\('login\/verify',[^\n]*\n\s+status\.textContent = '已登入 Pimo。';\s+location\.assign\('\/'\);/);
  assert.doesNotMatch(register, /\blocation\b/);
  const page = await (await h.call('/setup')).text();
  assert.match(page, /<section id="recovery-codes" hidden>[^]*?<ol id="codes"><\/ol>\s+<a href="\/">前往首頁<\/a>\s+<\/section>/);
});

test('site root serves the home page only for the configured host', async t => {
  const h = await harness(t);
  const reply = await h.call('/');
  assert.equal(reply.status, 200);
  assert.match(await reply.text(), /<title>今天 \| Pimo<\/title>/);
  assert.match(reply.headers.get('content-security-policy')!, /default-src 'none'/);
  assert.equal(reply.headers.get('cache-control'), 'no-store');

  const rejected = await h.call('/', 'GET', undefined, { Host: 'untrusted.example' });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.headers.get('location'), null);
});

test('host, origin, streamed body limit and authentication rate limit are enforced', async t => {
  const h = await harness(t);
  const cases: Record<string, string>[] = [{ Host: 'untrusted.example' }, { Origin: 'https://untrusted.example' }, { Origin: 'null' }];
  for (const header of cases) {
    assert.equal((await h.call('/api/auth/login/options', 'POST', {}, header)).status, 403);
  }
  const noOrigin = await h.app.request(h.config.origin + '/api/auth/login/options', { method: 'POST', headers: { Host: h.config.originHost } });
  assert.equal(noOrigin.status, 403);
  const tooLarge = await h.call('/api/auth/recovery', 'POST', { code: 'a'.repeat(128 * 1024) });
  assert.equal(tooLarge.status, 413);
  for (let index = 0; index < 12; index++) {
    assert.equal((await h.call('/api/auth/login/options', 'POST')).status, 401);
  }
  const limited = await h.call('/api/auth/login/options', 'POST');
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get('retry-after'));
});

test('first setup expires, verifies WebAuthn origin and RP, consumes challenges, and only enrolls once', async t => {
  const h = await harness(t);
  const expired = h.auth.issueSetup();
  h.store.db.exec('UPDATE setup_tokens SET expires = 0');
  assert.equal((await h.call('/api/auth/setup/options', 'POST', { token: expired })).status, 401);
  const token = h.auth.issueSetup();
  assert.notEqual(h.store.db.prepare('SELECT hash FROM setup_tokens').get()?.hash, token);
  const device = new SoftwareAuthenticator();
  for (const [origin, rpId, flags] of [
    ['https://untrusted.example', h.config.rpId, 0x45], [h.config.origin, 'untrusted.example', 0x45],
    [h.config.origin, h.config.rpId, 0x41]
  ] as const) {
    const { challengeId, options } = await (await h.call('/api/auth/setup/options', 'POST', { token })).json() as RegistrationOptions;
    assert.equal((await h.call('/api/auth/setup/verify', 'POST', { token, challengeId,
      response: device.registration(options.challenge, origin, rpId, flags) })).status, 401);
    assert.equal((await h.call('/api/auth/setup/verify', 'POST', { token, challengeId,
      response: device.registration(options.challenge, h.config.origin, h.config.rpId) })).status, 401);
  }
  const { recoveryCodes, setCookie } = await enroll(h, token, device);
  assert.equal(new Set(recoveryCodes).size, 10);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Max-Age=34560000/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.doesNotMatch(setCookie, /; Secure/);
  assert.equal((await h.call('/api/auth/setup/options', 'POST', { token })).status, 401);
  assert.throws(() => h.auth.issueSetup(), { code: 'setup_closed' });
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM credentials').get()?.n, 1);
});

test('signed assertions enforce counters, challenge expiry and replay, and step-up is session-bound', async t => {
  const h = await harness(t, { PM_ORIGIN: 'https://pm.example.test', PM_RP_ID: 'pm.example.test' });
  const { device, headers, setCookie } = await enroll(h);
  assert.match(setCookie, /^__Host-pm_session=/);
  assert.match(setCookie, /; Secure/);
  const sign = async (counter: number, expire = false) => {
    const options = await (await h.call('/api/auth/login/options', 'POST')).json() as AssertionOptions;
    if (expire) h.store.db.exec("UPDATE challenges SET expires = 0 WHERE kind = 'login'");
    const payload = { challengeId: options.challengeId, flowToken: options.flowToken,
      response: device.assertion(options.options.challenge, h.config.origin, h.config.rpId, counter) };
    Object.assign(payload.response.response, { userHandle: Buffer.from('pmeverything-owner').toString('base64url') });
    return { payload, response: await h.call('/api/auth/login/verify', 'POST', payload) };
  };
  assert.equal((await sign(1, true)).response.status, 401);
  const signed = await sign(1);
  assert.equal(signed.response.status, 200);
  assert.match(signed.response.headers.get('set-cookie')!, /Max-Age=34560000/);
  assert.equal((await h.call('/api/auth/login/verify', 'POST', signed.payload)).status, 401);
  assert.equal((await sign(1)).response.status, 401);
  await sign(2);
  const secondSession = (await sign(3)).response.headers.get('set-cookie')!.split(';')[0];
  const step = await (await h.call('/api/auth/step-up/options', 'POST', {}, headers)).json() as AssertionOptions;
  const payload = { challengeId: step.challengeId, response: device.assertion(step.options.challenge, h.config.origin, h.config.rpId, 4) };
  assert.equal((await h.call('/api/auth/step-up/verify', 'POST', payload, { Cookie: secondSession })).status, 401);
  assert.equal((await h.call('/api/auth/bank/verify', 'POST', payload, headers)).status, 401);
  assert.equal((await h.call('/api/auth/step-up/verify', 'POST', payload, headers)).status, 200);
  assert.equal(h.store.db.prepare('SELECT counter FROM credentials').get()?.counter, 4);
  const other = { Cookie: secondSession };
  const bank = await (await h.call('/api/auth/bank/options', 'POST', {}, other)).json() as AssertionOptions;
  const unlock = { challengeId: bank.challengeId, response: device.assertion(bank.options.challenge, h.config.origin, h.config.rpId, 5) };
  assert.equal((await h.call('/api/auth/bank/verify', 'POST', unlock, headers)).status, 401);
  assert.equal((await h.call('/api/auth/step-up/verify', 'POST', unlock, other)).status, 401);
  assert.equal((await h.call('/api/auth/bank/verify', 'POST', unlock, other)).status, 200);
  assert.equal((await h.call('/api/auth/bank/verify', 'POST', unlock, other)).status, 401);
  assert.equal((await (await h.call('/api/auth/device-token', 'POST', {}, other)).json()).code, 'step_up');
});

test('recovery atomically replaces old passkeys, sessions and pending device tokens after verification', async t => {
  const h = await harness(t);
  const first = await enroll(h);
  await loadStepUp(h, first.device, first.headers);
  const deviceRequest = await h.call('/api/auth/device-token', 'POST', undefined, first.headers);
  const pendingDevice = await deviceRequest.json() as { token: string };
  const code = first.recoveryCodes[0];
  assert.ok(!JSON.stringify(h.store.db.prepare('SELECT * FROM recovery_codes').all()).includes(code));
  const claim = await h.call('/api/auth/recovery', 'POST', { code });
  assert.equal(claim.status, 200);
  const { token } = await claim.json() as { token: string };
  assert.equal((await h.call('/api/auth/recovery', 'POST', { code })).status, 401);
  const device = new SoftwareAuthenticator();
  const { challengeId, options } = await (await h.call('/api/auth/setup/options', 'POST', { token })).json() as RegistrationOptions;
  assert.equal((await h.call('/api/auth/setup/verify', 'POST', { token, challengeId,
    response: device.registration(options.challenge, 'https://wrong.example.test', h.config.rpId) })).status, 401);
  assert.equal((await h.call('/api/system/status', 'GET', undefined, first.headers)).status, 200);
  const loginWith = async (authenticator: SoftwareAuthenticator) => {
    const { challengeId, options, flowToken } = await (await h.call('/api/auth/login/options', 'POST')).json() as AssertionOptions;
    return h.call('/api/auth/login/verify', 'POST', { challengeId, flowToken,
      response: authenticator.assertion(options.challenge, h.config.origin, h.config.rpId) });
  };
  const before = await loginWith(first.device);
  assert.equal(before.status, 200);
  const oldSession = { Cookie: before.headers.get('set-cookie')!.split(';')[0] };
  const recovered = await enroll(h, token, device);
  assert.deepEqual(recovered.recoveryCodes, []);
  assert.equal((await h.call('/api/auth/setup/options', 'POST', { token })).status, 401);
  assert.equal((await h.call('/api/auth/setup/options', 'POST', pendingDevice)).status, 401);
  assert.equal((await h.call('/api/system/status', 'GET', undefined, first.headers)).status, 401);
  assert.equal((await h.call('/api/system/status', 'GET', undefined, oldSession)).status, 401);
  assert.equal((await h.call('/api/system/status', 'GET', undefined, recovered.headers)).status, 200);
  assert.equal((await loginWith(first.device)).status, 401);
  assert.equal((await loginWith(recovered.device)).status, 200);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM credentials').get()?.n, 1);
  assert.ok(h.store.audit.list(Number.MAX_SAFE_INTEGER).some(row => row.transition === 'recovered'));
});

test('a stepped-up owner can issue one-time device tokens and manage passkeys securely', async t => {
  const h = await harness(t);
  const first = await enroll(h);
  const list = async (headers = first.headers) => (await (await h.call('/api/auth/passkeys', 'GET', undefined, headers)).json()) as {
    id: string; created: number; lastUsed: number | null; transports: string[];
  }[];
  const [original] = await list();
  assert.deepEqual(Object.keys(original), ['id', 'created', 'lastUsed', 'transports']);
  assert.equal(typeof original.created, 'number');
  assert.equal(original.lastUsed, null);
  assert.deepEqual(original.transports, ['internal']);
  const issue = () => h.call('/api/auth/device-token', 'POST', undefined, first.headers);
  const removal = '/api/auth/passkeys/' + original.id;
  assert.equal((await issue()).status, 403);
  assert.equal((await h.call(removal, 'DELETE', undefined, first.headers)).status, 403);
  await loadStepUp(h, first.device, first.headers);
  assert.ok((await list())[0].lastUsed! >= original.created);
  const last = await h.call(removal, 'DELETE', undefined, first.headers);
  assert.equal(last.status, 409);
  assert.equal((await last.json() as { code: string }).code, 'last_passkey');
  const issued = await issue();
  assert.equal(issued.status, 200);
  const expired = await issued.json() as { token: string };
  const db = h.store.db;
  assert.ok(db.prepare('SELECT hash FROM setup_tokens WHERE hash = ?').get(sha256(expired.token)));
  const expiry = Number(db.prepare('SELECT expires FROM setup_tokens').get()?.expires);
  assert.ok(expiry > Date.now() && expiry <= Date.now() + 15 * 60_000);
  db.exec('UPDATE setup_tokens SET expires = 0');
  assert.equal((await h.call('/api/auth/setup/options', 'POST', expired)).status, 401);
  const { token } = await (await issue()).json() as { token: string };
  const second = await enroll(h, token);
  assert.deepEqual(second.recoveryCodes, []);
  assert.equal((await h.call('/api/auth/setup/options', 'POST', { token })).status, 401);
  const countAudit = db.prepare('SELECT COUNT(*) AS n FROM audit');
  const beforeListing = countAudit.get()!.n;
  assert.equal((await list()).length, 2);
  assert.equal((await list(second.headers)).length, 2);
  assert.equal(countAudit.get()!.n, beforeListing);
  assert.equal((await h.call(removal, 'DELETE', undefined, { ...first.headers, Origin: 'https://wrong.test' })).status, 403);
  const bearer = { Authorization: 'Bearer ' + createAgent(h.store, 'device-test', ['demo.read']) };
  for (const [method, path] of [['DELETE', removal], ['GET', '/api/auth/passkeys'], ['POST', '/api/auth/device-token']]) {
    assert.equal((await h.call(path, method, undefined, bearer)).status, 403);
  }
  assert.equal((await h.call(removal, 'DELETE', undefined, first.headers)).status, 200);
  assert.deepEqual((await list()).map(row => row.id).filter(id => id === original.id), []);
  for (const transition of ['device_token_issued', 'device_enrolled', 'passkey_deleted']) {
    assert.ok(h.store.audit.list(Number.MAX_SAFE_INTEGER).some(row => row.transition === transition));
  }
});

test('deleting a passkey revokes every other session and invalidates pending device tokens and challenges', async t => {
  const h = await harness(t);
  const first = await enroll(h);
  const keys = await h.call('/api/auth/passkeys', 'GET', undefined, first.headers);
  const [original] = await keys.json() as { id: string }[];
  await loadStepUp(h, first.device, first.headers);
  const requestDevice = async (headers: { Cookie: string }) => {
    const response = await h.call('/api/auth/device-token', 'POST', undefined, headers);
    assert.equal(response.status, 200);
    return response.json() as Promise<{ token: string }>;
  };
  const second = await enroll(h, (await requestDevice(first.headers)).token);
  await loadStepUp(h, second.device, second.headers);
  const pending = await requestDevice(first.headers);
  const pendingFromRemover = await requestDevice(second.headers);
  assert.equal((await h.call('/api/auth/setup/options', 'POST', pending)).status, 200);
  const loginOptions = await h.call('/api/auth/login/options', 'POST', {});
  const login = await loginOptions.json() as AssertionOptions;
  const third = await h.call('/api/auth/login/verify', 'POST', {
    challengeId: login.challengeId, flowToken: login.flowToken,
    response: second.device.assertion(login.options.challenge, h.config.origin, h.config.rpId)
  });
  assert.equal(third.status, 200);
  const thirdSession = { Cookie: third.headers.get('set-cookie')!.split(';')[0] };
  const pendingLogin = await (await h.call('/api/auth/login/options', 'POST', {})).json() as AssertionOptions;
  const stepUp = await h.call('/api/auth/step-up/options', 'POST', {}, second.headers);
  assert.equal(stepUp.status, 200);
  const { challengeId, options } = await stepUp.json() as AssertionOptions;
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM challenges').get()?.n, 3);
  for (const headers of [first.headers, second.headers, thirdSession]) {
    assert.equal((await h.call('/api/approvals', 'GET', undefined, headers)).status, 200);
  }

  const deleted = await h.call('/api/auth/passkeys/' + original.id, 'DELETE', undefined, second.headers);
  assert.equal(deleted.status, 200);
  assert.equal((await h.call('/api/approvals', 'GET', undefined, second.headers)).status, 200);
  assert.equal((await h.call('/api/approvals', 'GET', undefined, first.headers)).status, 401);
  assert.equal((await h.call('/api/approvals', 'GET', undefined, thirdSession)).status, 401);
  for (const token of [pending, pendingFromRemover]) {
    assert.equal((await h.call('/api/auth/setup/options', 'POST', token)).status, 401);
  }
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM challenges').get()?.n, 0);
  assert.equal((await h.call('/api/auth/login/verify', 'POST', {
    challengeId: pendingLogin.challengeId, flowToken: pendingLogin.flowToken,
    response: second.device.assertion(pendingLogin.options.challenge, h.config.origin, h.config.rpId)
  })).status, 401);
  assert.equal((await h.call('/api/auth/step-up/verify', 'POST', { challengeId,
    response: second.device.assertion(options.challenge, h.config.origin, h.config.rpId) }, second.headers)).status, 401);
  await loadStepUp(h, second.device, second.headers);
  assert.ok(h.store.audit.list(Number.MAX_SAFE_INTEGER).some(row => row.transition === 'passkey_deleted'));
});

test('anonymous auth flooding cannot exhaust a logged-in owner’s step-up or logout quota', async t => {
  const h = await harness(t);
  const { device, headers } = await enroll(h);
  h.gateway.register('demo.approve', { risk: 'high', schema: z.null(), describe: () => '核可測試', run: () => ({}) }, 'high');
  const submitted = await h.call('/api/actions', 'POST', { name: 'demo.approve', input: null }, headers);
  const row = await submitted.json() as { id: string; payloadHash: string };
  for (const path of ['setup/options', 'setup/verify', 'login/options', 'login/verify']) {
    for (let index = 0; index < 12; index++) await h.call('/api/auth/' + path, 'POST', {});
  }
  assert.equal((await h.call('/api/auth/recovery', 'POST', {})).status, 429);
  for (let index = 0; index < 13; index++) {
    assert.equal((await h.call('/api/auth/step-up/options', 'POST')).status, 401);
  }
  await loadStepUp(h, device, headers);
  const approved = await h.call('/api/approvals/' + row.id + '/approve', 'POST', { payloadHash: row.payloadHash }, headers);
  assert.equal(approved.status, 200);
  for (let index = 0; index < 11; index++) {
    assert.equal((await h.call('/api/auth/step-up/options', 'POST', {}, headers)).status, 200);
  }
  assert.equal((await h.call('/api/auth/step-up/options', 'POST', {}, headers)).status, 429);
  const logout = await h.call('/api/auth/logout', 'POST', {}, headers);
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie')!, /Max-Age=0/);
  assert.equal((await h.call('/api/system/status', 'GET', undefined, headers)).status, 401);
});

test('session and cookie roll on use, expire after 180 idle days, and step-up expires after five minutes', async t => {
  const h = await harness(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { device, headers } = await enroll(h);
  const until = await loadStepUp(h, device, headers);
  assert.equal(until, now + 300_000);
  now = until;
  assert.equal((await (await h.call('/api/auth/device-token', 'POST', {}, headers)).json()).code, 'step_up');
  const status = () => h.call('/api/system/status', 'GET', undefined, headers);
  const day = 86_400_000;
  for (const elapsed of [31 * 60_000, 2 * day, 179 * day, 179 * day, 179 * day]) {
    now += elapsed;
    const response = await status();
    assert.equal(response.status, 200);
    assert.match(response.headers.get('set-cookie')!, /Max-Age=34560000/);
  }
  now += 180 * day;
  assert.equal((await status()).status, 401);
});
