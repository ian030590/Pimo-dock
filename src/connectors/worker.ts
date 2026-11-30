import { executeRequest } from './network.ts';
import type { RequestSpec } from './network.ts';
import { AppError, errorCode } from '../core/errors.ts';

process.once('message', async (spec: RequestSpec) => {
  let reply;
  try {
    reply = { ok: true, result: await executeRequest(spec) };
  } catch (error) {
    reply = { ok: false, code: errorCode(error), outcomeUncertain: error instanceof AppError && error.outcomeUncertain };
  }
  process.send?.(reply, () => process.disconnect?.());
});
