import { transaction } from '../../src/db/index.ts';
import { z } from 'zod';
import { AppError } from '../../src/core/errors.ts';
import type { Context, ModuleAction } from '../../src/core/modules.ts';

const iso = z.iso.date();
const start = z.strictObject({ startDate: iso });
const dayInput = z.strictObject({ date: iso });
const cycleInput = dayInput.partial().nullish();
const target = dayInput.extend({ expectedRev: z.int().nonnegative() });
const ref = z.strictObject({ book: z.string().min(1).max(12), chapter: z.int().positive(), verse: z.int().positive() });
const field = z.string().trim().max(4000);
const fields = z.strictObject({ ref: ref.nullable(), feeling: field, priority: field, lesson: field });
const save = target.extend({ ...fields.shape, ref: ref.nullish() });
const content = fields.extend({ text: z.string() });
const empty = { ref: null, text: '', feeling: '', priority: '', lesson: '' };
type Note = z.infer<typeof content>;
type Db = Context['db'];
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' }).format(Date.now());
const offset = (date: string, start: string) => (Date.parse(date) - Date.parse(start)) / 86400000;
const complete = (n: Note) => Boolean(n.ref && n.feeling && n.priority && n.lesson);
function cycle(db: Db, date: string) {
  const row = db.prepare("SELECT start FROM m_bible_cycles WHERE start<=? AND date(start,'+364 days')>=?").get(date,date);
  return row ? String(row.start) : null;
}
function note(db: Db, date: string) {
  const row = db.prepare('SELECT rev,content FROM m_bible_entries WHERE date=?').get(date);
  return row ? { rev: Number(row.rev), ...content.parse(JSON.parse(String(row.content))) } : { rev: 0, ...empty };
}
function replace(ctx: Context, date: string, rev: number, value: Note, cleared: boolean) {
  const { db, calendarDestination } = ctx;
  transaction(db, () => {
    const json = JSON.stringify(content.parse(value));
    const inCycle = "EXISTS (SELECT start FROM m_bible_cycles WHERE ? BETWEEN start AND date(start,'+364 days'))";
    const result = rev === 0
      ? db.prepare('INSERT OR IGNORE INTO m_bible_entries SELECT ?,1,? WHERE ' + inCycle).run(date,json,date)
      : db.prepare('UPDATE m_bible_entries SET content=?,rev=rev+1 WHERE date=? AND rev=? AND ' + inCycle).run(json,date,rev,date);
    if (!result.changes) throw new AppError('action_conflict');
    if (!calendarDestination) {
      db.prepare('DELETE FROM m_bible_sync WHERE day=?').run(date);
      return;
    }
    const p = ctx.reading!.passage(offset(date,cycle(db,date)!) + 1);
    const r = value.ref;
    const quote = r ? p.refs.find(c => c.book === r.book)!.name + ' ' + r.chapter + ':' + r.verse : '';
    const summary = '讀經 ' + p.label + (quote ? '｜金句 ' + quote : '');
    const description = cleared ? '讀經筆記已清除' : [p.label, ...(quote ? ['金句：' + quote + ' ' + value.text] : []),
      '寫感受：' + value.feeling, '定優先：' + value.priority, '思指教：' + value.lesson].join('\n');
    db.prepare(`INSERT INTO m_bible_sync(day,rev,destination,summary,description,cleared) VALUES (?,?,?,?,?,?)
      ON CONFLICT(day) DO UPDATE SET rev=excluded.rev,destination=excluded.destination,
      summary=excluded.summary,description=excluded.description,cleared=excluded.cleared,
      reconcile=(state='sending' OR (state='pending' AND (attempt>0 OR reconcile=1))),
      state='pending',attempt=0,next_at=0,action_id=NULL,error=NULL`)
      .run(date, rev + 1, calendarDestination, summary, description, Number(cleared));
  });
}
function write(ctx: Context, date: string, expectedRev: number, value: Note, cleared = false) {
  const { rev, ...before } = note(ctx.db,date);
  if (rev !== expectedRev) throw new AppError('action_conflict');
  const previous = ctx.db.prepare('SELECT cleared FROM m_bible_sync WHERE day=?').get(date);
  const wasCleared = previous ? Boolean(previous.cleared) : !Object.values(before).some(Boolean);
  replace(ctx,date,rev,value,cleared);
  return { result: { rev: rev + 1, complete: complete(value) }, undo: { date, expectedRev: rev + 1, before, wasCleared } };
}
function undo(value: unknown, ctx: Context) {
  const { date, expectedRev, before, wasCleared } = target.extend({ before: content, wasCleared: z.boolean().optional() }).parse(value);
  replace(ctx,date,expectedRev,before,wasCleared ?? !Object.values(before).some(Boolean));
}
function notes(db: Db, start: string) {
  return db.prepare("SELECT date,content FROM m_bible_entries WHERE date BETWEEN ? AND date(?,'+364 days') ORDER BY date")
    .all(start,start).map(r => ({ date: String(r.date), ...content.parse(JSON.parse(String(r.content))) }));
}
export function pending(db: Db, now: number, destination: string) {
  return db.prepare(`SELECT day,rev FROM m_bible_sync WHERE destination=? AND state IN ('pending','sending')
    AND next_at<=? ORDER BY next_at,day LIMIT 32`).all(destination,now).map(row => ({ day:String(row.day), rev:Number(row.rev) }));
}

const color = z.enum(['yellow','green','blue','pink','orange','purple']).nullable();
const verses = z.array(ref).min(1).max(200);
const highlight = z.strictObject({ verses, color });
const annotation = z.strictObject({ verses, note: field });
const markState = z.object({ color, note: field, updated: z.int() });
type Ref = z.infer<typeof ref>;
type Mark = z.infer<typeof markState>;
const verseKey = ' WHERE book=? AND chapter=? AND verse=?';

function putMark(db: Db, r: Ref, state: Mark | null) {
  if (state) db.prepare('INSERT OR REPLACE INTO m_bible_marks(book,chapter,verse,color,note,updated) VALUES (?,?,?,?,?,?)')
    .run(r.book,r.chapter,r.verse,state.color,state.note,state.updated);
  else db.prepare('DELETE FROM m_bible_marks' + verseKey).run(r.book,r.chapter,r.verse);
}
function changeMarks({db,reading}: Context, refs: Ref[], change: { color: Mark['color'] } | { note: string }) {
  return transaction(db, () => {
    const unique = new Map(refs.map(r => [JSON.stringify(r), r]));
    const select = db.prepare('SELECT color,note,updated FROM m_bible_marks' + verseKey);
    const undo = [...unique.values()].map(r => {
      if (!reading!.bookChapter(r.book,r.chapter)?.verses.some(([n]) => n === r.verse)) throw new AppError('invalid_input');
      const row = select.get(r.book,r.chapter,r.verse);
      const before = row ? markState.parse(row) : null;
      const state = { color: null, note: '', ...before, ...change, updated: Math.max(Date.now(), (before?.updated ?? 0) + 1) };
      const after = state.color || state.note ? state : null;
      putMark(db,r,after);
      return { ref: r, before, updated: after?.updated ?? null };
    });
    return { undo };
  });
}
function undoMarks(value: unknown, { db }: Context) {
  const changes = z.array(z.object({ ref, before: markState.nullable(), updated: z.int().nullable() })).parse(value);
  transaction(db, () => {
    const select = db.prepare('SELECT updated FROM m_bible_marks' + verseKey);
    for (const { ref: r, before, updated } of changes) {
      if ((select.get(r.book,r.chapter,r.verse)?.updated ?? null) !== updated) throw new AppError('action_conflict');
      putMark(db,r,before);
    }
  });
}

export const actions = {
  'bible.mark': {
    schema: highlight, risk: 'reversible', describe: () => '標記經文',
    run({ verses, color }, ctx) { return changeMarks(ctx,verses,{ color }); }, undo: undoMarks
  } satisfies ModuleAction<z.infer<typeof highlight>>,
  'bible.note': {
    schema: annotation, risk: 'reversible', describe: () => '經文筆記',
    run({ verses, note }, ctx) { return changeMarks(ctx,verses,{ note }); }, undo: undoMarks
  } satisfies ModuleAction<z.infer<typeof annotation>>,
  'bible.start': {
    schema: start, risk: 'reversible', describe: () => '開始一年讀經計畫',
    run({ startDate }, { db }) {
      if (!db.prepare("INSERT INTO m_bible_cycles SELECT ? WHERE NOT EXISTS (SELECT start FROM m_bible_cycles WHERE date(start,'+364 days')>=?) AND date(?,'+364 days') IS NOT NULL")
        .run(startDate,startDate,startDate).changes) throw new AppError('action_conflict');
      return { result: { startDate }, undo: { startDate } };
    },
    undo(value, { db }) {
      const { startDate } = start.parse(value);
      if (!db.prepare(`DELETE FROM m_bible_cycles WHERE start=? AND NOT EXISTS
        (SELECT date FROM m_bible_entries WHERE date BETWEEN ? AND date(?,'+364 days') AND content<>?)`)
        .run(startDate,startDate,startDate,JSON.stringify(content.parse(empty))).changes) throw new AppError('action_conflict');
    }
  } satisfies ModuleAction<z.infer<typeof start>>,
  'bible.day': {
    schema: dayInput, risk: 'read', describe: () => '讀取當日經文與筆記',
    run({ date }, { db, reading: bible }) {
      const start = cycle(db,date);
      const day = start ? offset(date,start) + 1 : 0;
      const n = note(db,date);
      const reading = day ? bible!.chapters(day) : [];
      const marks = db.prepare('SELECT book,chapter,verse,color,note FROM m_bible_marks WHERE book=? AND chapter=? ORDER BY verse');
      return { result: { marks: reading.flatMap(c => marks.all(c.book,c.chapter)), date, cycle: start, day, passage: day ? bible!.passage(day).label : '', chapters: reading,
        note: { ...n, complete: complete(n) } } };
    }
  } satisfies ModuleAction<z.infer<typeof dayInput>>,
  'bible.save': {
    schema: save, risk: 'reversible', describe: () => '儲存讀經筆記',
    run({ date, expectedRev, ref, feeling, priority, lesson }, ctx) {
      const { db } = ctx;
      const start = cycle(db,date);
      if (!start) throw new AppError('invalid_input');
      const text = ref ? ctx.reading!.chapters(offset(date,start) + 1).find(c => c.book === ref.book && c.chapter === ref.chapter)?.verses[ref.verse - 1]?.[1] : '';
      if (text === undefined) throw new AppError('invalid_input');
      return write(ctx,date,expectedRev,{ ref: ref ?? null, text, feeling, priority, lesson });
    }, undo
  } satisfies ModuleAction<z.infer<typeof save>>,
  'bible.remind': {
    schema: z.strictObject({ day: iso }), risk: 'reversible', describe: ({ day }) => day + ' 讀經提醒',
    async run({ day }, { db, submit, reading }) {
      if (!submit) throw new AppError('forbidden');
      const start = cycle(db, day);
      if (!start) return { undo: null };
      const fired = Date.now();
      const added = db.prepare('INSERT OR IGNORE INTO m_bible_reminders VALUES (?, ?)').run(day, fired).changes;
      if (added) {
        const n = offset(day, start) + 1;
        await submit('system.push.send', { title: '該讀聖經了', body: `第 ${n} 天 · ${reading!.passage(n).label}`, url: '/#bible' }, 'push/bible/' + day);
      }
      return { undo: added ? { day, fired } : null };
    },
    undo(value, { db }) {
      if (value === null) return;
      const { day, fired } = z.object({ day: iso, fired: z.int() }).parse(value);
      db.prepare('DELETE FROM m_bible_reminders WHERE day=? AND fired=?').run(day, fired);
    }
  } satisfies ModuleAction<{ day: string }>,
  'bible.clear': {
    schema: target, risk: 'reversible', describe: () => '清除讀經筆記',
    run({ date, expectedRev }, ctx) {
      const { db } = ctx;
      if (!cycle(db,date)) throw new AppError('invalid_input');
      return write(ctx,date,expectedRev,empty,true);
    }, undo
  } satisfies ModuleAction<z.infer<typeof target>>,
  'bible.progress': {
    schema: cycleInput, risk: 'read', describe: () => '查看讀經進度',
    run(input, { db }) {
      const now = today(), start = cycle(db,input?.date ?? now);
      const done = new Set((start ? notes(db,start) : []).filter(complete).map(n => offset(n.date,start!) + 1));
      const elapsed = start ? offset(now,start) : 0;
      const past = Math.max(0, Math.min(365,elapsed));
      let streak = 0;
      for (let d = done.has(elapsed + 1) ? elapsed + 1 : past; d > 0 && done.has(d); d--) streak++;
      return { result: { cycle: start, day: start && elapsed >= 0 && elapsed < 365 ? elapsed + 1 : null,
        completed: done.size, behind: past - [...done].filter(d => d <= past).length, streak } };
    }
  } satisfies ModuleAction<z.infer<typeof cycleInput>>,
  'bible.export': {
    schema: cycleInput, risk: 'read', describe: () => '匯出讀經筆記',
    run(input, { db, reading }) {
      const start = cycle(db,input?.date ?? today());
      const rows = start ? notes(db,start).filter(n => n.ref || n.feeling || n.priority || n.lesson) : [];
      const markdown = rows.map(n => {
        const r = n.ref;
        const p = reading!.passage(offset(n.date,start!) + 1);
        const quote = r ? p.refs.find(c => c.book === r.book)!.name + ' ' + r.chapter + ':' + r.verse + ' ' + n.text : '';
        return ['## ' + n.date + '　' + p.label, '選金句：' + quote, '寫感受：' + n.feeling,
          '定優先：' + n.priority, '思指教：' + n.lesson].join('\n\n');
      }).join('\n\n');
      return { result: { markdown } };
    }
  } satisfies ModuleAction<z.infer<typeof cycleInput>>
};
