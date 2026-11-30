#!/usr/bin/env node
import { Auth } from './auth/auth.ts';
import { createBackup, verifyBackup, writeSnapshot } from './backup/backup.ts';
import { identifier, loadConfig } from './config.ts';
import { createAgent, listAgents, revokeAgent } from './core/agents.ts';
import { AppError, errorBody } from './core/errors.ts';
import { openStore } from './core/store.ts';
import { Gateway } from './core/gateway.ts';
import { transaction } from './db/index.ts';
import { Deployments } from './deployment/deployments.ts';

const usage = '指令格式有誤。請參考 README.md 的指令清單。';
const [group, command, ...args] = process.argv.slice(2);

async function readCredential() {
  const invalid = '憑證格式有誤。請從標準輸入提供一行不超過 64 KB 的憑證。';
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 64 * 1024 + 2) throw new Error(invalid);
    chunks.push(bytes);
  }
  const value = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  if (!value || Buffer.byteLength(value) > 64 * 1024 || /[\r\n\0]/.test(value)) throw new Error(invalid);
  return value;
}

async function main() {
  const config = loadConfig();
  if (group === 'deployment') {
    const store = openStore(config);
    try {
      const deployments = new Deployments(store, new Gateway(store, config.approvalDelay), config.deploymentDir);
      if (command === 'intake' && args.length === 0) await deployments.intake();
      else if (command === 'snapshot' && args.length === 1) await writeSnapshot(store, args[0]);
      else if (['activating','live','rolled_back','failed'].includes(command) && args.length === 4) {
        deployments.record(args[0], args[1], args[2], command as 'activating' | 'live' | 'rolled_back' | 'failed', args[3]);
      } else throw new Error(usage);
    } finally { store.db.close(); }
    return;
  }
  if (group === 'backup' && (command === 'verify' || command === 'restore')) {
    const reads = command === 'verify' ? args : args.slice(2);
    if ((command === 'restore' && (args[0] !== '--to' || !args[1])) ||
        (reads.length !== 0 && (reads.length !== 2 || reads[0] !== '--from' || !reads[1]))) throw new Error(usage);
    console.log(JSON.stringify(await verifyBackup(config, reads[1], command === 'restore' ? args[1] : undefined)));
    return;
  }

  const valid = (group === 'backup' && command === 'create' && !args.length) ||
    (group === 'audit' && command === 'verify' && !args.length) ||
    (group === 'auth' && command === 'setup-token' && !args.length) ||
    (group === 'agent' && ((command === 'create' && (args.length === 2 || (args.length === 3 && args[1] === '--actions'))) ||
      (command === 'list' && !args.length) || (command === 'revoke' && args.length === 1))) ||
    (group === 'vault' && ((command === 'list' && !args.length) ||
      (['set', 'delete'].includes(command) && args.length === 1 && identifier.safeParse(args[0]).success)));
  if (!valid) throw new Error(usage);

  const store = openStore(config);
  try {
    if (group === 'auth') console.log(new Auth(store, config).issueSetup());
    else if (group === 'audit') console.log(JSON.stringify({ ok: true, events: transaction(store.db, () => store.audit.verify()) }));
    else if (group === 'backup') console.log(await createBackup(config, store));
    else if (group === 'agent') {
      if (command === 'create') console.log(createAgent(store, args[0], args.at(-1)!.split(',')));
      else if (command === 'list') console.log(JSON.stringify(listAgents(store)));
      else {
        revokeAgent(store, args[0]);
        console.log('已撤銷代理程式權杖。');
      }
    } else if (group === 'vault') {
      if (command === 'list') console.log(JSON.stringify(store.vault.list()));
      else if (command === 'delete') {
        if (!store.vault.delete(args[0])) throw new AppError('not_found');
        console.log('已刪除憑證。');
      } else {
        store.vault.set(args[0], await readCredential());
        console.log('已加密保存憑證。');
      }
    }
  } finally {
    store.db.close();
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof AppError) {
    const { body } = errorBody(error.code, 'cli');
    console.error(body.what + body.fix);
  } else if (error instanceof Error && /^[\u3400-\u9fff]/u.test(error.message)) {
    console.error(error.message);
  } else {
    console.error('指令執行失敗。請確認資料目錄、金鑰檔、備份位置及服務帳號的權限。');
  }
  process.exitCode = 1;
}
