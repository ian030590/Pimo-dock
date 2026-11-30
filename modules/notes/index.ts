import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../src/core/errors.ts';
import type { Context, ModuleAction } from '../../src/core/modules.ts';

const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}]+$/u);
const fields = z.strictObject({
  title: line(160), body: z.string().max(24000),
  tags: z.array(line(40).regex(/^[^,，]+$/)).max(20).default([]), pinned: z.boolean().default(false)
});
const target = z.strictObject({ id: z.uuid(), updated: z.int().optional() });
const edit = fields.extend(target.shape);
const search = z.strictObject({ q: z.string().trim().max(160).default('') }).nullish();
const snapshot = fields.extend({ id: z.uuid(), updated: z.int() });
type Note = z.infer<typeof snapshot>;
type Db = Context['db'];

function decode(row: ReturnType<ReturnType<Db['prepare']>['get']>) {
  if (!row) throw new AppError('not_found');
  return snapshot.parse({ ...row, tags: JSON.parse(String(row.tags)), pinned: Boolean(row.pinned) });
}
function insert(db: Db, note: Note) {
  db.prepare('INSERT INTO m_notes_entries (id,title,body,tags,pinned,updated) VALUES (?,?,?,?,?,?)')
    .run(note.id, note.title, note.body, JSON.stringify(note.tags), Number(note.pinned), note.updated);
}
function remove(db: Db, id: string, updated: number) {
  if (!db.prepare('DELETE FROM m_notes_entries WHERE id=? AND updated=?').run(id, updated).changes)
    throw new AppError('action_conflict');
}
function replace(db: Db, note: Note, updated: number) {
  if (!db.prepare('UPDATE m_notes_entries SET title=?,body=?,tags=?,pinned=?,updated=? WHERE id=? AND updated=?')
    .run(note.title, note.body, JSON.stringify(note.tags), Number(note.pinned), note.updated, note.id, updated).changes)
    throw new AppError('action_conflict');
}
function list(db: Db, q = '') {
  return db.prepare(`SELECT * FROM m_notes_entries WHERE instr(lower(title),lower(?)) OR instr(lower(body),lower(?))
    OR instr(lower(tags),lower(?)) ORDER BY pinned DESC, updated DESC, rowid DESC`).all(q,q,q).map(decode);
}
export const actions = {
  'notes.create': {
    schema: fields, risk: 'reversible', describe: () => '新增筆記',
    run(input, { db }) {
      const note = { ...input, id: randomUUID(), updated: Date.now() };
      insert(db, note);
      return { result: { id: note.id }, undo: { id: note.id, updated: note.updated } };
    },
    undo(value, { db }) {
      const { id, updated } = target.required().parse(value);
      remove(db, id, updated);
    }
  } satisfies ModuleAction<z.infer<typeof fields>>,
  'notes.edit': {
    schema: edit, risk: 'reversible', describe: () => '編輯筆記',
    run(input, { db }) {
      const before = decode(db.prepare('SELECT * FROM m_notes_entries WHERE id=?').get(input.id));
      const updated = Math.max(Date.now(), before.updated + 1);
      replace(db, { ...input, updated }, input.updated ?? before.updated);
      return { result: { id: input.id }, undo: { before, updated } };
    },
    undo(value, { db }) {
      const { before, updated } = z.object({ before: snapshot, updated: z.int() }).parse(value);
      replace(db, before, updated);
    }
  } satisfies ModuleAction<z.infer<typeof edit>>,
  'notes.delete': {
    schema: target, risk: 'reversible', describe: () => '刪除筆記',
    run({ id, updated }, { db }) {
      const before = decode(db.prepare('SELECT * FROM m_notes_entries WHERE id=?').get(id));
      remove(db, id, updated ?? before.updated);
      return { result: { id }, undo: before };
    },
    undo(value, { db }) { insert(db, snapshot.parse(value)); }
  } satisfies ModuleAction<z.infer<typeof target>>,
  'notes.list': {
    schema: search, risk: 'read', describe: () => '查詢筆記',
    run: (input, { db }) => ({ result: list(db, input?.q) })
  } satisfies ModuleAction<z.infer<typeof search>>,
  'notes.export': {
    schema: z.strictObject({}).nullish(), risk: 'read', describe: () => '匯出筆記',
    run: (_, { db }) => ({ result: { markdown: list(db).map(note => [
      '# ' + note.title, ...(note.pinned ? ['已置頂'] : []),
      ...(note.tags.length ? ['標籤：' + note.tags.join('、')] : []), note.body
    ].join('\n\n')).join('\n\n---\n\n') } })
  } satisfies ModuleAction
};
