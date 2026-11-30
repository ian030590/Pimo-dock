import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../src/core/errors.ts';
import type { Context, ModuleAction } from '../../src/core/modules.ts';
import { exportCalendar } from './ical.ts';

const zone = 'Asia/Taipei' as const;
const date = z.iso.date().refine(s => !s.startsWith('0000'));
const time = z.string().regex(/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d$/)
  .refine(s => date.safeParse(s.slice(0,10)).success);
const fields = z.strictObject({
  title: z.string().trim().min(1).max(160).regex(/^[^\p{Cc}]+$/u),
  allDay: z.boolean(), start: z.union([date,time]), end: z.union([date,time]),
  location: z.string().trim().max(320).regex(/^[^\p{Cc}]*$/u).default(''),
  note: z.string().max(24000).regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/).default(''),
  repeat: z.enum(['none','daily','weekly','monthly','yearly']).default('none'),
  until: date.nullable().default(null)
}).refine(e => [e.start,e.end].every(s => (s.length === 10) === e.allDay) && e.end >= e.start &&
  (!e.until || (e.repeat !== 'none' && e.until >= e.start.slice(0,10))));
const target = z.strictObject({ id: z.uuid(), updated: z.int().optional() });
const edit = fields.safeExtend(target.shape);
const snapshot = fields.safeExtend({ id: z.uuid(), updated: z.int(), tz: z.literal(zone),
  source: z.string().nullable(), source_id: z.string().nullable() });
export type Event = z.infer<typeof snapshot>;
type Db = Context['db'];
const dayMs = 86400000;
function stamp(s: string) { return Date.parse(s.length === 10 ? s + 'T00:00Z' : s + 'Z'); }
function format(n: number, allDay: boolean) { return new Date(n).toISOString().slice(0,allDay ? 10 : 16); }
function decode(row: ReturnType<ReturnType<Db['prepare']>['get']>) {
  if (!row) throw new AppError('not_found');
  return snapshot.parse({ ...row, allDay: Boolean(row.allDay) });
}
function values(e: Event) {
  return [e.title, Number(e.allDay), e.start, e.end, e.location, e.note, e.repeat, e.until, e.updated];
}
function insert(db: Db, e: Event) {
  db.prepare(`INSERT INTO m_calendar_events
    (title,allDay,start,end,location,note,repeat,until,updated,id,tz,source,source_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(...values(e), e.id, e.tz, e.source, e.source_id);
}
function remove(db: Db, id: string, updated: number) {
  if (!db.prepare('DELETE FROM m_calendar_events WHERE id=? AND updated=?').run(id, updated).changes)
    throw new AppError('action_conflict');
}
function replace(db: Db, e: Event, previous: number) {
  if (!db.prepare(`UPDATE m_calendar_events SET title=?,allDay=?,start=?,end=?,location=?,note=?,repeat=?,until=?,updated=?
    WHERE id=? AND updated=?`).run(...values(e), e.id, previous).changes) throw new AppError('action_conflict');
}
const range = z.strictObject({ from: date, to: date }).refine(r => r.from <= r.to);
const agenda = z.strictObject({ day: date });
function occurrences(db: Db, from: string, to: string) {
  const result: { event: Event, start: string, end: string }[] = [];
  const lower = stamp(from), upper = stamp(to) + dayMs;
  const candidates = db.prepare("SELECT * FROM m_calendar_events WHERE start <= ? AND (repeat != 'none' OR end >= ?)").all(to+'T23:59',from);
  for (const row of candidates) {
    const event = decode(row), first = stamp(event.start);
    const duration = stamp(event.end) - first;
    const span = duration + (event.allDay ? dayMs : 0);
    const last = Math.min(upper, event.until ? stamp(event.until) + dayMs : upper);
    const step = (event.repeat === 'weekly' ? 7 : 1) * dayMs;
    let start = first;
    if (event.repeat !== 'none') start += Math.max(0, Math.floor((lower - span - first) / step)) * step;
    for (; start < last; start += step) {
      const local = format(start,event.allDay);
      const matches = (event.repeat !== 'monthly' || local.slice(8,10) === event.start.slice(8,10)) &&
        (event.repeat !== 'yearly' || local.slice(5,10) === event.start.slice(5,10));
      if (matches && (start >= lower || start + span > lower))
        result.push({ event, start: local, end: format(start + duration,event.allDay) });
      if (event.repeat === 'none') break;
    }
  }
  return result.sort((a,b) => a.start.localeCompare(b.start) || a.event.id.localeCompare(b.event.id));
}
export const actions = {
  'calendar.create': {
    schema: fields, risk: 'reversible', describe: () => '新增行程',
    run(input, { db }) {
      const note = { ...input, tz: zone, source: null, source_id: null, id: randomUUID(), updated: Date.now() };
      insert(db, note);
      return { result: { id: note.id }, undo: { id: note.id, updated: note.updated } };
    },
    undo(value, { db }) {
      const { id, updated } = target.required().parse(value);
      remove(db, id, updated);
    }
  } satisfies ModuleAction<z.infer<typeof fields>>,
  'calendar.edit': {
    schema: edit, risk: 'reversible', describe: () => '編輯行程',
    run(input, { db }) {
      const before = decode(db.prepare('SELECT * FROM m_calendar_events WHERE id=?').get(input.id));
      const updated = Math.max(Date.now(), before.updated + 1);
      replace(db, { ...before, ...input, updated }, input.updated ?? before.updated);
      return { result: { id: input.id }, undo: { before, updated } };
    },
    undo(value, { db }) {
      const { before, updated } = z.object({ before: snapshot, updated: z.int() }).parse(value);
      replace(db, before, updated);
    }
  } satisfies ModuleAction<z.infer<typeof edit>>,
  'calendar.delete': {
    schema: target, risk: 'reversible', describe: () => '刪除行程',
    run({ id, updated }, { db }) {
      const before = decode(db.prepare('SELECT * FROM m_calendar_events WHERE id=?').get(id));
      remove(db, id, updated ?? before.updated);
      return { result: { id }, undo: before };
    },
    undo(value, { db }) { insert(db, snapshot.parse(value)); }
  } satisfies ModuleAction<z.infer<typeof target>>,
  'calendar.range': {
    schema: range, risk: 'read', describe: () => '查詢日曆',
    run: ({ from, to }, { db }) => ({ result: occurrences(db, from, to) })
  } satisfies ModuleAction<z.infer<typeof range>>,
  'calendar.agenda': {
    schema: agenda, risk: 'read', describe: () => '查詢當日行程',
    run: ({ day }, { db }) => ({ result: occurrences(db, day, day) })
  } satisfies ModuleAction<z.infer<typeof agenda>>,
  'calendar.export': {
    schema: z.strictObject({}).nullish(), risk: 'read', describe: () => '匯出日曆',
    run: (_, { db }) => ({ result: { ics: exportCalendar(db.prepare('SELECT * FROM m_calendar_events ORDER BY start,id').all().map(decode)) } })
  } satisfies ModuleAction
};
