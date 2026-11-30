import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../src/core/errors.ts';
import type { Context, ModuleAction } from '../../src/core/modules.ts';

type Db = Context['db'];
const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' });
const statuses = ['順利','有風險','卡住','完成'] as const;
const status = z.enum(statuses), percent = z.int().min(0).max(100), date = z.iso.date();
const key = z.strictObject({ id: z.uuid() }), version = z.int(), target = key.extend({ updated: version.optional() });
const line = z.string().trim().min(1).max(160).regex(/^[^\p{Cc}]+$/u);
const teamFields = z.strictObject({ name: line, note: z.string().max(24000).default('') });
const streamFields = z.strictObject({ title: line, owner: line, target: date.nullable().default(null) });
const updateFields = z.strictObject({ date, text: z.string().trim().min(1).max(24000),
  status: status.nullable().default(null), percent: percent.nullable().default(null) });
const common = { id: z.uuid(), updated: version, source: z.string().nullable(), source_id: z.string().nullable() };
const schemas = {
  teams: teamFields.extend({ ...common, archived: z.union([z.literal(0),z.literal(1)]) }),
  workstreams: streamFields.extend({ ...common, team: z.uuid(), status, percent, created: date }),
  updates: updateFields.extend({ ...common, workstream: z.uuid(), posted: version })
};
type Table = keyof typeof schemas;
type Row<T extends Table = Table> = z.infer<(typeof schemas)[T]>;
function get<T extends Table>(db: Db, table: T, id: string, expected?: number): Row<T> {
  const row = db.prepare('SELECT * FROM m_team_' + table + ' WHERE id=?').get(id);
  if (!row) throw new AppError('not_found');
  if (expected !== undefined && row.updated !== expected) throw new AppError('action_conflict');
  return schemas[table].parse(row) as Row<T>;
}
function children(db: Db, id: string) {
  return db.prepare('SELECT * FROM m_team_updates WHERE workstream=? ORDER BY date,posted,id').all(id).map(r => schemas.updates.parse(r));
}
function streams(db: Db, id: string) {
  return db.prepare('SELECT * FROM m_team_workstreams WHERE team=? ORDER BY title,id').all(id).map(r => schemas.workstreams.parse(r));
}
function timeline(stream: Row<'workstreams'>, updates: Row<'updates'>[]) {
  let status = stream.status, percent = stream.percent;
  return updates.map(row => {
    const before = { status, percent };
    status = row.status ?? status;
    percent = row.percent ?? percent;
    return { ...row, before, after: { status, percent } };
  });
}
function detail(db: Db, team: Row<'teams'>, today: string) {
  const counts = { 順利: 0, 有風險: 0, 卡住: 0, 完成: 0 };
  const priority = { 卡住: 0, 有風險: 1, 順利: 2, 完成: 3 };
  const workstreams = streams(db, team.id).map(row => {
    const latest = timeline(row, children(db,row.id)).at(-1) ?? null;
    const item = { ...row, ...latest?.after, latest,
      stale: Date.parse(today) - Date.parse(latest?.date ?? row.created) >= 7 * 86400000 };
    counts[item.status]++;
    return item;
  }).sort((a,b) => priority[a.status] - priority[b.status] || Number(b.stale) - Number(a.stale));
  return { ...team, counts, workstreams };
}
function atomic<T>(db: Db, fn: () => T) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = fn(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
const change = z.strictObject({ table: z.enum(['teams','workstreams','updates']), id: z.uuid(),
  before: z.unknown(), expected: version.nullable() });
type Change = z.infer<typeof change>;
function put(db: Db, table: Table, id: string, row: Row | null, exists: boolean) {
  if (!row) {
    if (table === 'teams' && streams(db,id).length) throw new AppError('action_conflict');
    db.prepare('DELETE FROM m_team_' + table + ' WHERE id=?').run(id);
    return;
  }
  const fields = Object.entries(row);
  if (exists) db.prepare('UPDATE m_team_' + table + ' SET ' + fields.map(([k]) => k+'=?').join(',') + ' WHERE id=?')
    .run(...fields.map(([,v]) => v),id);
  else db.prepare('INSERT INTO m_team_' + table + ' (' + fields.map(([k]) => k).join(',') + ') VALUES (' +
    fields.map(() => '?').join(',') + ')').run(...fields.map(([,v]) => v));
}
type Save = <T extends Table>(table: T, before: Row<T> | null, after: Row<T> | null) => void;
function write<I>(schema: z.ZodType<I>, label: string, run: (i: I, db: Db, save: Save) => string) {
  return { schema, risk: 'reversible', describe: () => label,
    run(i,{ db }) {
      return atomic(db, () => {
        const undo: Change[] = [];
        const id = run(i,db,(table,before,after) => {
          const id = (after ?? before)!.id;
          put(db,table,id,after,!!before);
          undo.unshift({ table,id,before,expected: after?.updated ?? null });
        });
        return { result: { id }, undo };
      });
    },
    undo(value,{ db }) {
      atomic(db, () => {
        for (const {table,id,before,expected} of change.array().parse(value)) {
          if (expected !== null) get(db,table,id,expected);
          else if (db.prepare('SELECT id FROM m_team_' + table + ' WHERE id=?').get(id)) throw new AppError('action_conflict');
          put(db,table,id,before === null ? null : schemas[table].parse(before),expected !== null);
        }
      });
    }
  } satisfies ModuleAction<I>;
}
const fresh = () => ({ id: randomUUID(), updated: Date.now(), source: null, source_id: null });
const next = (row: Row) => Math.max(Date.now(),row.updated+1);
function touch(db: Db, save: Save, id: string, expected?: number) {
  const row = get(db,'workstreams',id,expected);
  const updated = next(row);
  save('workstreams',row,{ ...row, updated });
  return updated;
}
function read<I>(schema: z.ZodType<I>, label: string, fn: (db: Db, i: I) => unknown) {
  return { schema, risk: 'read', describe: () => label, run: (i,{db}) => ({ result: fn(db,i) }) } satisfies ModuleAction<I>;
}
export const actions = {
  'team.create': write(teamFields,'新增團隊',(i,db,save) => {
    const row = { ...fresh(), ...i, archived: 0 as const };
    save('teams',null,row); return row.id;
  }),
  'team.edit': write(teamFields.extend(target.shape),'編輯團隊',(i,db,save) => {
    const row = get(db,'teams',i.id,i.updated);
    save('teams',row,{ ...row,name:i.name,note:i.note,updated:next(row) }); return row.id;
  }),
  'team.archive': write(target.extend({ archived:z.boolean() }),'變更團隊封存狀態',(i,db,save) => {
    const row = get(db,'teams',i.id,i.updated);
    save('teams',row,{ ...row,archived:i.archived ? 1 : 0,updated:next(row) }); return row.id;
  }),
  'team.delete': write(target,'刪除團隊',(i,db,save) => {
    save('teams',get(db,'teams',i.id,i.updated),null); return i.id;
  }),
  'team.workstream.create': write(streamFields.extend({ team:z.uuid(),status:status.default('順利'),percent:percent.default(0) }),
    '新增工作項目',(i,db,save) => {
      get(db,'teams',i.team);
      const row = { ...fresh(), ...i,created:day.format(new Date()) };
      save('workstreams',null,row); return row.id;
    }),
  'team.workstream.edit': write(streamFields.extend(target.shape),'編輯工作項目',(i,db,save) => {
    const row = get(db,'workstreams',i.id,i.updated);
    save('workstreams',row,{ ...row,...i,updated:next(row) }); return i.id;
  }),
  'team.workstream.delete': write(target,'刪除工作項目',(i,db,save) => {
    const row = get(db,'workstreams',i.id,i.updated);
    for (const update of children(db,i.id)) save('updates',update,null);
    save('workstreams',row,null); return i.id;
  }),
  'team.update.post': write(updateFields.extend({ workstream:z.uuid(),updated:version.optional() }),'新增進度更新',(i,db,save) => {
    const { updated,...fields } = i;
    const posted = touch(db,save,i.workstream,updated);
    const row = { ...fields,...fresh(),posted };
    save('updates',null,row); return row.id;
  }),
  'team.update.edit': write(updateFields.extend(target.shape),'編輯進度更新',(i,db,save) => {
    const row = get(db,'updates',i.id,i.updated);
    touch(db,save,row.workstream);
    save('updates',row,{ ...row,...i,updated:next(row) }); return row.id;
  }),
  'team.update.delete': write(target,'刪除進度更新',(i,db,save) => {
    const row = get(db,'updates',i.id,i.updated);
    touch(db,save,row.workstream);
    save('updates',row,null); return row.id;
  }),
  'team.overview': read(z.strictObject({}).nullish(),'查詢團隊看板',db => {
    const today = day.format(new Date());
    const rows = db.prepare('SELECT * FROM m_team_teams ORDER BY name,id').all().map(r => schemas.teams.parse(r));
    return { today,teams:rows.filter(r => !r.archived).map(r => detail(db,r,today)), archived:rows.filter(r => r.archived) };
  }),
  'team.detail': read(key,'查詢團隊',(db,i) => detail(db,get(db,'teams',i.id),day.format(new Date()))),
  'team.history': read(key,'查詢進度歷程',(db,i) => timeline(get(db,'workstreams',i.id),children(db,i.id)).reverse()),
  'team.export': read(key.extend({ from:date,to:date }).refine(i => i.from <= i.to),'匯出團隊週報',(db,i) => {
    const team = get(db,'teams',i.id);
    const lines = ['# '+team.name+'週報',i.from+' ～ '+i.to];
    for (const row of streams(db,i.id)) {
      const last = timeline(row,children(db,row.id).filter(u => u.date <= i.to)).at(-1);
      if (row.created > i.to && !last) continue;
      lines.push('## '+row.title,(last?.after.status ?? row.status)+' · '+(last?.after.percent ?? row.percent)+'%',
        last && last.date >= i.from ? last.date+'　'+last.text : '期間內沒有更新。');
    }
    return { markdown:lines.join('\n\n') };
  })
};
