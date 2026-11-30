import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AppError } from '../core/errors.ts';
import type { ErrorCode } from '../core/errors.ts';
import { requestTimeoutMs, type RequestSpec } from './network.ts';

export const connectorErrors = [
  'auth_expired', 'permission_missing', 'rate_limited', 'network', 'timeout', 'invalid_response', 'blocked_host', 'action_conflict', 'not_found'
] as const;

const worker = fileURLToPath(new URL('./worker.ts', import.meta.url));
type Reply = { ok: true; result: unknown } | { ok: false; code: ErrorCode; outcomeUncertain?: boolean };

export function runConnector(spec: RequestSpec, workerFile = worker): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const env = process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
    const child = fork(workerFile, [], { env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
    let settled = false;
    const fail = (code: ErrorCode) => finish({ ok: false, code });
    const timer = setTimeout(() => fail('timeout'), requestTimeoutMs(spec));
    function finish(reply: Reply) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (reply.ok) resolve(reply.result);
      else reject(new AppError(reply.code, reply.outcomeUncertain === true));
    }
    child.once('error', () => fail('network'));
    child.once('exit', () => fail('network'));
    child.once('message', (reply: Reply) => {
      if (reply?.ok === true || (reply?.ok === false && connectorErrors.some(code => code === reply.code))) finish(reply);
      else fail('network');
    });
    child.send(spec, error => { if (error) fail('network'); });
  });
}
