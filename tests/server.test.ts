import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { AssertionOptions, RegistrationOptions } from './fixtures/harness.ts';
import { fixtureModule, workspace } from './fixtures/harness.ts';
import { SoftwareAuthenticator } from './fixtures/webauthn.ts';

const execute = promisify(execFile);
const zod = new URL('../node_modules/zod/index.js', import.meta.url).href;
const action = `
import { z } from ${JSON.stringify(zod)};
export const actions = {
  'persist.run': {
    risk: 'high', schema: z.object({ name: z.string(), pause: z.boolean() }).strict(),
    describe: ({ name }) => '執行 ' + name,
    async run({ name, pause }, { db }) {
      db.prepare('INSERT INTO m_persist_runs(name) VALUES (?)').run(name);
      if (pause) await new Promise(() => {});
      return { result: { name } };
    }
  },
  'persist.count': {
    risk: 'read', schema: z.null(), describe: () => '查詢執行次數',
    run(_, { db }) { return { result: db.prepare('SELECT name, COUNT(*) AS count FROM m_persist_runs GROUP BY name ORDER BY name').all() }; }
  }
};`;

async function availablePort() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = socket.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return address.port;
}

async function eventually<T>(check: () => Promise<T | undefined>, description: string) {
  const limit = Date.now() + 10_000;
  while (Date.now() < limit) {
    const result = await check();
    if (result !== undefined) return result;
    await delay(50);
  }
  assert.fail('Timed out: ' + description);
}

type Status = { id: string; state: string; payloadHash: string; result: unknown };

test('real loopback server persists state, resumes scheduled work and isolates interrupted execution', { timeout: 45_000 }, async t => {
  let server: ChildProcess | undefined;
  let logs = '';
  const stop = async (signal: NodeJS.Signals = 'SIGTERM') => {
    const current = server;
    if (!current) return;
    if (current.exitCode === null && current.signalCode === null) {
      const exited = once(current, 'exit');
      current.kill(signal);
      await exited;
    }
    server = undefined;
  };
  const port = await availablePort();
  const origin = `http://localhost:${port}`;
  const w = workspace(t, { PM_PORT: String(port), PM_ORIGIN: origin, PM_APPROVAL_DELAY_MS: '1500' }, () => stop('SIGKILL'));
  fixtureModule(w.config.modulesDir, 'persist', action,
    [{ name: 'persist.run', risk: 'high' }, { name: 'persist.count', risk: 'read' }],
    'CREATE TABLE m_persist_runs (name TEXT NOT NULL);');
  fixtureModule(w.config.modulesDir, 'disabled', 'export const actions = {};', []);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    ...w.env };
  const cli = async (args: string[]) => (await execute(process.execPath, ['src/cli.ts', ...args], { env })).stdout.trim();
  let cookie: string | undefined;
  const call = (path: string, method = 'GET', body?: unknown) => fetch(origin + path, {
    method, headers: { Origin: origin,
      ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(3000)
  });
  const start = async (extra: NodeJS.ProcessEnv = {}) => {
    logs = '';
    server = spawn(process.execPath, ['src/server.ts'], { env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const current = server;
    current.stdout?.on('data', chunk => { logs += chunk; });
    current.stderr?.on('data', chunk => { logs += chunk; });
    await eventually(async () => {
      if (current.exitCode !== null) assert.fail(logs);
      const health = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(300) }).catch(() => undefined);
      if (health?.ok) {
        assert.deepEqual(await health.json(), { ok: true });
        return true;
      }
    }, 'healthz');
  };
  const expectOk = async (response: Response) => {
    assert.equal(response.status, 200, await response.clone().text());
    return response;
  };
  const submit = async (name: string, input: unknown) => (await expectOk(await call('/api/actions', 'POST', { name, input }))).json() as Promise<Status>;
  const status = async (id: string) => (await expectOk(await call('/api/actions/' + id))).json() as Promise<Status>;
  const approve = async (row: Status) => expectOk(await call('/api/approvals/' + row.id + '/approve', 'POST', { payloadHash: row.payloadHash }));

  await start();
  await assert.rejects(execute(process.execPath, ['src/server.ts'], { env, timeout: 8000 }), /資料目錄已由另一個服務程序使用/);
  const token = await cli(['auth', 'setup-token']);
  const device = new SoftwareAuthenticator();
  const setup = await (await expectOk(await call('/api/auth/setup/options', 'POST', { token }))).json() as RegistrationOptions;
  const enrolled = await expectOk(await call('/api/auth/setup/verify', 'POST', { token, challengeId: setup.challengeId,
    response: device.registration(setup.options.challenge, origin, 'localhost') }));
  cookie = enrolled.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await enrolled.json() as { recoveryCodes: string[] }).recoveryCodes.length, 10);
  const step = await (await expectOk(await call('/api/auth/step-up/options', 'POST'))).json() as AssertionOptions;
  await expectOk(await call('/api/auth/step-up/verify', 'POST', { challengeId: step.challengeId,
    response: device.assertion(step.options.challenge, origin, 'localhost') }));
  await expectOk(await call('/api/modules/disabled/disable', 'POST'));
  const pending = await submit('persist.run', { name: 'pending', pause: false });
  const scheduled = await submit('persist.run', { name: 'scheduled', pause: false });
  await approve(scheduled);
  assert.equal((await status(scheduled.id)).state, 'scheduled');
  await stop();

  await start();
  assert.equal((await status(pending.id)).state, 'pending');
  const passkeys = await (await expectOk(await call('/api/auth/passkeys'))).json() as { created: number }[];
  assert.equal(passkeys.length, 1);
  assert.equal(typeof passkeys[0].created, 'number');
  const modules = await (await expectOk(await call('/api/modules'))).json() as { id: string; enabled: boolean }[];
  assert.equal(modules.find(module => module.id === 'disabled')?.enabled, false);
  await eventually(async () => (await status(scheduled.id)).state === 'succeeded' ? true : undefined, 'scheduled work');
  assert.deepEqual((await submit('persist.count', null)).result, [{ name: 'scheduled', count: 1 }]);

  const interrupted = await submit('persist.run', { name: 'interrupted', pause: true });
  await approve(interrupted);
  await eventually(async () => {
    const count = await submit('persist.count', null);
    return Array.isArray(count.result) && count.result.some(row => row.name === 'interrupted') ? true : undefined;
  }, 'interrupted action performs the initial write');
  assert.equal((await status(interrupted.id)).state, 'executing');
  await stop('SIGKILL');

  await start();
  assert.equal((await status(interrupted.id)).state, 'needs_attention');
  assert.deepEqual((await submit('persist.count', null)).result, [{ name: 'interrupted', count: 1 }, { name: 'scheduled', count: 1 }]);
  const events = JSON.parse(await cli(['audit', 'verify'])) as { events: number };
  assert.ok(events.events > 10);
  const source = await cli(['backup', 'create']);
  assert.equal((JSON.parse(await cli(['backup', 'verify', '--from', source])) as { auditEvents: number }).auditEvents, events.events);
  const restored = join(w.root, 'restored');
  await cli(['backup', 'restore', '--to', restored, '--from', source]);
  await stop();
  await start({ PM_DATA_DIR: restored });
  assert.equal((await status(pending.id)).state, 'pending');
  assert.equal((await status(interrupted.id)).state, 'needs_attention');
  assert.deepEqual((await submit('persist.count', null)).result, [{ name: 'interrupted', count: 1 }, { name: 'scheduled', count: 1 }]);
});
