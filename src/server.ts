import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { loadConfig } from './config.ts';
import { openRuntime } from './core/runtime.ts';
import { createApp } from './http/app.ts';
import { logFailure } from './core/errors.ts';
import { claimServer } from './db/index.ts';
import type { DatabaseSync } from './db/index.ts';

let lock: DatabaseSync | undefined;
try {
  const config = loadConfig();
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  lock = claimServer(join(config.dataDir, 'server-lock.sqlite'));
  const runtime = await openRuntime(config);
  const app = createApp(runtime);
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, () => {
    console.log(JSON.stringify({ event: 'started', port: config.port }));
  });
  server.once('error', () => {
    console.error('無法啟動網頁服務。請確認 PM_HOST 可使用，並檢查 PM_PORT 是否已被其他程式占用。');
    process.exit(1);
  });
  let work: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (!server.listening) return;
    work ??= runtime.gateway.tick()
      .catch(() => logFailure('scheduler_failed', randomUUID()))
      .finally(() => { work = undefined; });
  }, 100);
  const scheduled = new Set<Promise<void>>();
  const checkSchedules = () => {
    const job = runtime.scheduler.tick().catch(() => logFailure('module_schedule_failed', randomUUID()))
      .finally(() => { scheduled.delete(job); });
    scheduled.add(job);
  };
  runtime.rag.index.start();
  checkSchedules();
  const minute = setInterval(checkSchedules, 30_000);
  const stop = () => {
    clearInterval(minute);
    clearInterval(timer);
    const literatureStopped=runtime.literature.stop();
    server.close(async () => {
      await Promise.all([work, ...scheduled,literatureStopped,runtime.rag.index.stop()]);
      runtime.store.db.close();
      lock?.close();
      console.log(JSON.stringify({ event: 'stopped' }));
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch (error) {
  lock?.close();
  const message = error instanceof Error && /^[\u3400-\u9fff]/u.test(error.message) ? error.message :
    '系統無法啟動。請檢查資料目錄與設定，並請維護人員確認資料庫狀態。';
  console.error(message);
  process.exitCode = 1;
}
