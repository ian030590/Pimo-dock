import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { identifier } from '../../src/config.ts';
import { AppError } from '../../src/core/errors.ts';
import type { Context, ModuleAction } from '../../src/core/modules.ts';

type Db = Context['db'];
const id = z.uuid(), stamp = z.int(), target = z.strictObject({ id, updated: stamp.optional() });
const profileFields = z.strictObject({ name: identifier, kind: z.enum(['Claude Code','Codex','Hermes','其他']),
  note: z.string().max(4000).default(''), enabled: z.boolean().default(true) });
const jobFields = z.strictObject({ profile: id, title: z.string().trim().min(1).max(160),
  instructions: z.string().max(12000), priority: z.enum(['一般','優先']).default('一般') });
const state = z.enum(['待派工','執行中','完成','失敗','已停止']);
const jobRow = jobFields.extend({ id, state, stopRequested: z.number(), created: stamp, claimed: stamp.nullable(),
  finished: stamp.nullable(), summary: z.string(), log: z.string(), updated: stamp });
const profileRow = profileFields.extend({ id, enabled: z.number(), deleted: z.number(), updated: stamp });
type Job = z.infer<typeof jobRow>;
type Profile = z.infer<typeof profileRow>;
const empty = z.strictObject({}).nullish();
const conflict = (): never => { throw new AppError('action_conflict'); };
function atomic<T>(db: Db, fn: () => T) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = fn(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function write<T>(schema: z.ZodType<T>, label: string, run: (input: T, db: Db) => { result: unknown; undo: unknown },
  undo: (data: unknown, db: Db) => void) {
  return { schema, risk: 'reversible', describe: () => label,
    run: (input, { db }) => atomic(db, () => run(input, db)),
    undo: (data, { db }) => atomic(db, () => undo(data, db)) } satisfies ModuleAction<T>;
}
function read<T>(schema: z.ZodType<T>, label: string, fn: (db: Db, input: T) => unknown) {
  return { schema, risk: 'read', describe: () => label, run: (input, { db }) => ({ result: fn(db,input) }) } satisfies ModuleAction<T>;
}
function profile(db: Db, key: string) {
  const row = db.prepare('SELECT * FROM m_agents_profiles WHERE id=? AND deleted=0').get(key);
  if (!row) throw new AppError('not_found');
  return profileRow.parse(row);
}
function active(db: Db, key: string, runningOnly = false) {
  return db.prepare("SELECT id FROM m_agents_jobs WHERE profile=? AND (state='執行中' OR (state='待派工' AND ?=0)) LIMIT 1").get(key, Number(runningOnly));
}
function saveProfile(db: Db, p: Profile, expected?: number) {
  if (!p.deleted && db.prepare('SELECT id FROM m_agents_profiles WHERE name=? AND id<>? AND deleted=0').get(p.name,p.id)) conflict();
  const old = db.prepare('SELECT name FROM m_agents_profiles WHERE id=?').get(p.id);
  if ((p.deleted && active(db,p.id)) || (old && old.name !== p.name && active(db,p.id,true))) conflict();
  const values = [p.name,p.kind,p.note,p.enabled,p.deleted,p.updated,p.id];
  if (expected === undefined) db.prepare('INSERT INTO m_agents_profiles(name,kind,note,enabled,deleted,updated,id) VALUES(?,?,?,?,?,?,?)').run(...values);
  else if (!db.prepare('UPDATE m_agents_profiles SET name=?,kind=?,note=?,enabled=?,deleted=?,updated=? WHERE id=? AND updated=?').run(...values,expected).changes) conflict();
}
function editProfile(db: Db, before: Profile, patch: Partial<Profile>, expected?: number) {
  const updated = Math.max(Date.now(),before.updated+1);
  saveProfile(db,{ ...before,...patch,updated },expected ?? before.updated);
  return { result: { id:before.id }, undo: { before,updated } };
}
function undoProfile(data: unknown, db: Db) {
  const { before,updated } = z.strictObject({ before:profileRow,updated:stamp }).parse(data);
  saveProfile(db,before,updated);
}
function job(db: Db, key: string) {
  const row = db.prepare('SELECT * FROM m_agents_jobs WHERE id=?').get(key);
  if (!row) throw new AppError('not_found');
  return jobRow.parse(row);
}
function logLines(j: Job, from: 'owner'|'agent', lines: string[]) {
  return JSON.stringify([...JSON.parse(j.log),...lines.map(text => ({ time:Date.now(),from,text }))].slice(-500));
}
function saveJob(db: Db, j: Job, before?: Job, expected?: number) {
  if (!j.finished) profile(db,j.profile);
  const values = [j.profile,j.title,j.instructions,j.priority,j.state,j.stopRequested,j.created,j.claimed,j.finished,j.summary,j.log,j.updated,j.id];
  if (!before) db.prepare('INSERT INTO m_agents_jobs(profile,title,instructions,priority,state,stopRequested,created,claimed,finished,summary,log,updated,id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...values);
  else if (!db.prepare('UPDATE m_agents_jobs SET profile=?,title=?,instructions=?,priority=?,state=?,stopRequested=?,created=?,claimed=?,finished=?,summary=?,log=?,updated=? WHERE id=? AND updated=? AND state=?')
    .run(...values,expected ?? before.updated,before.state).changes) conflict();
}
function change(db: Db, before: Job, patch: Partial<Job>, expected?: number) {
  const updated = Math.max(Date.now(),before.updated+1);
  saveJob(db,{ ...before,...patch,updated },before,expected);
  return { result:{ id:before.id },undo:{ before,updated } };
}
function undoJob(data: unknown, db: Db) {
  if (data === null) return;
  const { before,updated } = z.strictObject({ before:jobRow,updated:stamp }).parse(data);
  saveJob(db,before,job(db,before.id),updated);
}
function removeJob(db: Db, key: string, updated: number) {
  if (!db.prepare('DELETE FROM m_agents_jobs WHERE id=? AND updated=?').run(key,updated).changes) conflict();
}
function createJob(input: z.infer<typeof jobFields>,db: Db) {
  if (!profile(db,input.profile).enabled) conflict();
  const now = Date.now(), key = randomUUID();
  saveJob(db,{ ...input,id:key,created:now,updated:now,claimed:null,finished:null,state:'待派工',stopRequested:0,
    summary:'',log:JSON.stringify([{ time:now,from:'owner',text:'派工' }]) });
  return { result:{ id:key },undo:{ id:key,updated:now } };
}
function undoCreate(data: unknown, db: Db) {
  const { id,updated } = target.required().parse(data);
  removeJob(db,id,updated);
}
const jobView = (j: Job) => ({ ...j,stopRequested:!!j.stopRequested,log:JSON.parse(j.log) });
const filter = z.strictObject({ profile:id.optional() }).nullish();
const report = z.strictObject({ name:identifier,id,lines:z.array(z.string().min(1).max(4000)).max(50).default([]),
  finish:z.enum(['完成','失敗']).optional(),summary:z.string().max(4000).optional() }).refine(v => !v.summary || v.finish);
export const actions = {
  'agents.profile.create': write(profileFields,'新增代理程式',(input,db) => {
    const p = { ...input,id:randomUUID(),enabled:Number(input.enabled),deleted:0,updated:Date.now() };
    saveProfile(db,p);
    return { result:{ id:p.id },undo:{ before:{ ...p,deleted:1 },updated:p.updated } };
  },undoProfile),
  'agents.profile.edit': write(profileFields.extend(target.shape),'編輯代理程式',(v,db) =>
    editProfile(db,profile(db,v.id),{ name:v.name,kind:v.kind,note:v.note,enabled:Number(v.enabled) },v.updated),undoProfile),
  'agents.profile.delete': write(target,'刪除代理程式',(v,db) => editProfile(db,profile(db,v.id),{ deleted:1 },v.updated),undoProfile),
  'agents.job.create': write(jobFields,'新增派工',createJob,undoCreate),
  'agents.job.edit': write(jobFields.extend(target.shape),'編輯派工',(v,db) => {
    const j = job(db,v.id);
    if (j.state !== '待派工' || (v.profile !== j.profile && !profile(db,v.profile).enabled)) conflict();
    return change(db,j,{ profile:v.profile,title:v.title,instructions:v.instructions,priority:v.priority },v.updated);
  },undoJob),
  'agents.job.cancel': write(target,'取消派工',(v,db) => {
    const j = job(db,v.id);
    if (j.state !== '待派工') conflict();
    return change(db,j,{ state:'已停止',finished:Date.now(),log:logLines(j,'owner',['取消派工']) },v.updated);
  },undoJob),
  'agents.job.request-stop': write(target,'要求停止',(v,db) => {
    const j = job(db,v.id);
    if (j.state !== '執行中' || j.stopRequested) conflict();
    return change(db,j,{ stopRequested:1,log:logLines(j,'owner',['要求停止']) },v.updated);
  },undoJob),
  'agents.job.retry': write(target,'重新派工',(v,db) => {
    const j = job(db,v.id);
    if (!['失敗','已停止'].includes(j.state) || (v.updated !== undefined && v.updated !== j.updated)) conflict();
    return createJob(jobFields.parse({ title:j.title,profile:j.profile,instructions:j.instructions,priority:j.priority }),db);
  },undoCreate),
  'agents.job.delete': write(target,'刪除工作',(v,db) => {
    const j = job(db,v.id);
    if (!j.finished) conflict();
    removeJob(db,j.id,v.updated ?? j.updated);
    return { result:{ id:j.id },undo:j };
  },(data,db) => saveJob(db,jobRow.parse(data))),
  // The gateway scopes tokens to actions. Context carries no identity to bind the supplied name to a token.
  'agents.job.claim': write(z.strictObject({ name:identifier }),'領取工作',({ name },db) => {
    const row = db.prepare(`SELECT j.* FROM m_agents_jobs j JOIN m_agents_profiles p ON j.profile=p.id
      WHERE p.name=? AND p.enabled=1 AND p.deleted=0 AND j.state='待派工'
      ORDER BY j.priority='優先' DESC,j.created,j.rowid LIMIT 1`).get(name);
    if (!row) return { result:null,undo:null };
    const j = jobRow.parse(row);
    const { undo } = change(db,j,{ state:'執行中',claimed:Date.now(),log:logLines(j,'agent',['領取工作']) });
    return { result:jobView(job(db,j.id)),undo };
  },undoJob),
  'agents.job.report': write(report,'回報工作',(v,db) => {
    const j = job(db,v.id);
    if (j.state !== '執行中' || profile(db,j.profile).name !== v.name) conflict();
    const stopRequested = !!j.stopRequested;
    const next = stopRequested ? '已停止' : v.finish;
    if (!next && !v.lines.length) return { result:{ stopRequested },undo:null };
    const { undo:{ updated } } = change(db,j,{ state:next ?? j.state,finished:next ? Date.now() : null,
      log:logLines(j,'agent',v.lines),summary:v.summary ?? '' });
    const previous = JSON.parse(j.log) as unknown[];
    const undo = { id:j.id,updated,previousUpdated:j.updated,added:v.lines.length,
      dropped:previous.slice(0,Math.max(0,previous.length+v.lines.length-500)) };
    return { result:{ stopRequested },undo };
  },(data,db) => {
    if (data === null) return;
    const v = z.strictObject({ id,updated:stamp,previousUpdated:stamp,added:z.int().min(0).max(50),
      dropped:z.array(z.strictObject({ time:stamp,from:z.enum(['agent','owner']),text:z.string() })).max(50) }).parse(data);
    const j = job(db,v.id), lines = JSON.parse(j.log) as unknown[];
    saveJob(db,{ ...j,state:'執行中',finished:null,summary:'',updated:v.previousUpdated,
      log:JSON.stringify([...v.dropped,...lines.slice(0,lines.length-v.added)]) },j,v.updated);
  }),
  'agents.profiles': read(empty,'查詢代理程式',db => db.prepare(`SELECT p.id,p.name,p.kind,p.note,p.enabled,p.updated,
    (SELECT count(*) FROM m_agents_jobs j WHERE j.profile=p.id AND j.finished IS NULL) AS active
    FROM m_agents_profiles p WHERE deleted=0 ORDER BY name`).all().map(p => ({ ...p,enabled:!!p.enabled }))),
  'agents.board': read(filter,'查詢工作看板',(db,v) => db.prepare(`SELECT j.id,j.profile,p.name,j.title,j.priority,j.state,
    j.stopRequested,j.created,j.updated FROM m_agents_jobs j JOIN m_agents_profiles p ON p.id=j.profile
    WHERE (? IS NULL OR j.profile=?) ORDER BY j.state,j.priority='優先' DESC,j.created,j.rowid`)
    .all(v?.profile ?? null,v?.profile ?? null).map(j => ({ ...j,stopRequested:!!j.stopRequested }))),
  'agents.job.detail': read(z.strictObject({ id }),'查詢工作紀錄',(db,v) => jobView(job(db,v.id))),
  'agents.export': read(empty,'匯出派工紀錄',db => ({
    profiles:db.prepare('SELECT id,name,kind,note,enabled,updated FROM m_agents_profiles WHERE deleted=0 ORDER BY name').all()
      .map(p => ({ ...p,enabled:!!p.enabled })),
    jobs:db.prepare(`SELECT j.*,p.name FROM m_agents_jobs j JOIN m_agents_profiles p ON p.id=j.profile
      ORDER BY j.created,j.rowid`).all().map(({ name,...row }) => ({ ...jobView(jobRow.parse(row)),name }))
  }))
};
