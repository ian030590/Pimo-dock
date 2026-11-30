import { syntheticBible } from './bible.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/server';
import { loadConfig } from '../../src/config.ts';
import { openRuntime } from '../../src/core/runtime.ts';
import { createApp } from '../../src/http/app.ts';
import { SoftwareAuthenticator } from './webauthn.ts';

export function workspace(t: TestContext, extra: NodeJS.ProcessEnv = {}, close?: () => void | Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'pm-test-'));
  t.after(async () => {
    await close?.();
    rmSync(root, { recursive: true, force: true });
  });
  const env = { PM_DATA_DIR: join(root, 'data'), PM_MASTER_KEY_FILE: join(root, 'master.key'),
    PM_MODULES_DIR: join(root, 'modules'),
    PM_BIBLE_DATA_DIR: extra.PM_MODULES_DIR && !('PM_BIBLE_DATA_DIR' in extra) ? syntheticBible(join(root,'bible')) : undefined, ...extra };
  return { root, env, config: loadConfig(env) };
}

export async function harness(t: TestContext, extra: NodeJS.ProcessEnv = {}) {
  let close: (() => void) | undefined;
  const w = workspace(t, extra, () => close?.());
  const runtime = await openRuntime(w.config);
  close = () => runtime.store.db.close();
  const app = createApp(runtime);
  const call = (path: string, method = 'GET', body?: unknown, headers?: Record<string, string>) => Promise.resolve(app.request(
    w.config.origin + path, {
      method,
      headers: { Host: w.config.originHost, ...(method === 'GET' ? {} : { Origin: w.config.origin }),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    }));
  return { ...w, ...runtime, app, call };
}
export type Harness = Awaited<ReturnType<typeof harness>>;
export type RegistrationOptions = { challengeId: string; options: PublicKeyCredentialCreationOptionsJSON };
export type AssertionOptions = { challengeId: string; flowToken?: string; options: PublicKeyCredentialRequestOptionsJSON };

export async function enroll(h: Harness, token = h.auth.issueSetup(), device = new SoftwareAuthenticator()) {
  const response = await h.call('/api/auth/setup/options', 'POST', { token });
  assert.equal(response.status, 200);
  const { options, challengeId } = await response.json() as RegistrationOptions;
  const session = await h.call('/api/auth/setup/verify', 'POST', {
    token, challengeId, response: device.registration(options.challenge, h.config.origin, h.config.rpId)
  });
  assert.equal(session.status, 200, await session.clone().text());
  const setCookie = session.headers.get('set-cookie')!;
  const { recoveryCodes } = await session.json() as { recoveryCodes: string[] };
  return { device, setCookie, recoveryCodes, headers: { Cookie: setCookie.split(';')[0] } };
}

export async function loadStepUp(h: Harness, device: SoftwareAuthenticator, headers: { Cookie: string }, kind: 'step-up' | 'bank' = 'step-up') {
  const reply = await h.call(`/api/auth/${kind}/options`, 'POST', {}, headers);
  assert.equal(reply.status, 200);
  const { challengeId, options } = await reply.json() as AssertionOptions;
  const completed = await h.call(`/api/auth/${kind}/verify`, 'POST', {
    challengeId, response: device.assertion(options.challenge, h.config.origin, h.config.rpId)
  }, headers);
  assert.equal(completed.status, 200);
  return (await completed.json())[kind === 'bank' ? 'bankUntil' : 'stepUpUntil'] as number;
}

export function fixtureModule(root: string, id: string, source: string, actions: unknown[], migration?: string) {
  const folder = join(root, id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'module.json'), JSON.stringify({
    id, name: id, group: '學習', version: '1.0.0', provides: { actions }, migrations: migration && './migrations'
  }));
  if (migration) {
    mkdirSync(join(folder, 'migrations'));
    writeFileSync(join(folder, 'migrations', '0001_init.sql'), migration);
  }
  writeFileSync(join(folder, 'index.ts'), source);
}
