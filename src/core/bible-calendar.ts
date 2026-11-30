import { z } from 'zod';
import { googleCalendar } from '../connectors/google-calendar.ts';
import { sha256 } from '../db/index.ts';
import type { ModuleActor } from './agents.ts';
import type { Modules } from './modules.ts';
import type { Store } from './store.ts';
import type { Gateway } from './gateway.ts';
import { AppError, errorCode, errorBody, type ErrorCode } from './errors.ts';

const action = 'system.calendar.upsert';
const actor: ModuleActor = { kind: 'module', id: 'module:bible', actions: [action] };
const job = z.strictObject({ day:z.iso.date(), rev:z.int().positive(), attempt:z.int().positive() });

export function bibleCalendar(store: Store, gateway: Gateway, calendar: string | undefined, modules: Modules, send?: Parameters<typeof googleCalendar>[2]) {
  const db = store.db;
  const enabled = () => modules.hasPending('bible') && modules.enabled('bible');
  const destination = 'google-calendar:' + calendar;
  const grant = { id:'bible-calendar-' + sha256(destination).slice(0,32), actor:actor.id, actions:[action],
    purpose:'讀經筆記同步到 Google 日曆', destination };
  const configured = () => Boolean(calendar && db.prepare("SELECT version FROM vault WHERE id='bible-google'").get());
  const authorize = () => gateway.grants.require(actor.id,action,destination);
  const sync = googleCalendar(store.vault,calendar ?? '',send);
  gateway.register(action,{
    schema: job, risk: 'high', automationScope: () => destination,
    describe: ({ day }) => day + ' 讀經筆記同步到指定的 Google 日曆',
    async run({day,rev,attempt}, id, _, caller) {
      if (caller?.kind !== 'module' || caller.id !== actor.id || !configured()) throw new AppError('forbidden');
      const row = db.prepare("UPDATE m_bible_sync SET action_id=? WHERE day=? AND rev=? AND attempt=? AND destination=? AND state='sending' RETURNING *")
        .get(id,day,rev,attempt,destination);
      if (!row) throw new AppError('action_conflict');
      const projection = { day, rev, summary: String(row.summary), description: String(row.description), cleared: Number(row.cleared) };
      await sync(projection, attempt > 1 || Boolean(row.reconcile), () => {
        authorize();
        if (!configured()) throw new AppError('auth_expired');
        const current = db.prepare('SELECT rev FROM m_bible_sync WHERE day=? AND rev=? AND action_id=?').get(day, rev, id);
        if (!enabled() || !current) throw new AppError('action_conflict');
      });
      return {};
    }
  },'high',enabled,'1');
  function authorized() {
    try {
      authorize();
      return true;
    } catch (error) {
      if (errorCode(error) !== 'grant_missing') throw error;
      return false;
    }
  }
  let busy = false;
  async function tick() {
    if (busy || !configured() || !enabled() || !authorized()) return;
    busy = true;
    try {
      const rows = await modules.pending('bible',Date.now(),destination);
      for (const { day, rev } of rows) {
        if (!configured() || !authorized() || !enabled()) break;
        const claim = db.prepare("UPDATE m_bible_sync SET state='sending',attempt=attempt+1 WHERE day=? AND rev=? RETURNING attempt").get(day,rev);
        if (!claim) continue;
        const attempt = Number(claim.attempt);
        try {
          const receipt = await gateway.submit(actor, action,{day,rev,attempt},`calendar/${day}/${rev}/${attempt}`);
          if (receipt.state !== 'succeeded') throw new AppError(receipt.error ?? 'network');
          db.prepare("UPDATE m_bible_sync SET state='synced',error=NULL WHERE day=? AND rev=?").run(day,rev);
        } catch (e) {
          const code = errorCode(e);
          const retry = ['network','rate_limited','timeout','grant_missing'].includes(code);
          const delay = Math.min(3600000,30000 * 2**Math.min(attempt-1,8)) * (0.75+Math.random()/2);
          db.prepare('UPDATE m_bible_sync SET state=?,error=?,next_at=? WHERE day=? AND rev=?')
            .run(retry?'pending':'failed',code,Date.now()+Math.round(delay),day,rev);
        }
      }
    } finally { busy = false; }
  }
  function status(day: string) {
    if (!enabled()) throw new AppError('action_disabled');
    if (!configured()) return { state:'尚未設定 Google 日曆', hint:'筆記只會儲存在本機。請設定 PM_BIBLE_CALENDAR_ID 並將 bible-google 金鑰存入保險箱，再重新啟動服務。' };
    const perDay = db.prepare('SELECT state FROM m_bible_sync WHERE destination=? AND day=?').get(destination,day)?.state;
    const labels: Record<string, string> = { synced: '已同步', failed: '失敗', sending: '待同步', pending: '待同步' };
    const daily = labels[String(perDay)] ?? '';
    if (!authorized()) return { state:'需要授權', grant, daily };
    const failed = db.prepare("SELECT day,error,action_id FROM m_bible_sync WHERE destination=? AND state='failed' ORDER BY day LIMIT 1").get(destination);
    const counts = db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE state IN ('pending','sending')) AS pending
      FROM m_bible_sync WHERE destination=?`).get(destination)!;
    const problem = failed && errorBody(failed.error as ErrorCode,String(failed.action_id)).body;
    const state = failed ? '失敗' : counts.pending ? `待同步 ${counts.pending} 天` : counts.total ? '已同步' : '已開啟同步';
    return { state, daily,
      hint:problem && [failed.day, problem.what, '本機筆記已保存。', problem.fix, failed.action_id].join(' '), failed:Boolean(failed) };
  }
  function retry() {
    if (!enabled()) throw new AppError('action_disabled');
    db.prepare("UPDATE m_bible_sync SET state='pending',next_at=0 WHERE destination=? AND state='failed'").run(destination);
  }
  return { configured, tick, status, retry };
}
