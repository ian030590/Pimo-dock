import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../src/core/errors.ts';
import type { Context, ModuleAction } from '../../src/core/modules.ts';

const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}]+$/u);
const kind = z.enum(['Google Drive', 'Dropbox', 'pCloud', 'NAS', '本機', '其他']);
const fields = z.strictObject({
  name: line(160), kind,
  path: line(4096).refine(path => !/^https?:/i.test(path) ||
    (/^https?:\/\/[^/\\\s]/i.test(path) && !/[\\\s]/.test(path) && URL.canParse(path))),
  collection: line(160).or(z.literal('')).default(''),
  tags: z.array(line(40).regex(/^[^,，]+$/)).max(20).default([]),
  note: z.string().max(8000).default(''), starred: z.boolean().default(false)
});
const target = z.strictObject({ id: z.uuid(), updated: z.int().optional() });
const edit = fields.extend(target.shape);
const snapshot = fields.extend({ id: z.uuid(), updated: z.int(), source: z.string().nullable(), source_id: z.string().nullable() });
const search = z.strictObject({ q: z.string().trim().max(160).optional(), kind: kind.optional(), collection: z.string().max(160).optional() }).nullish();
type Entry = z.infer<typeof snapshot>;
type Db = Context['db'];

function decode(row: ReturnType<ReturnType<Db['prepare']>['get']>) {
  if (!row) throw new AppError('not_found');
  return snapshot.parse({ ...row, tags: JSON.parse(String(row.tags)), starred: Boolean(row.starred) });
}
function get(db: Db, id: string) {
  return decode(db.prepare('SELECT * FROM m_files_entries WHERE id=?').get(id));
}
function values(e: Entry) {
  return [e.name, e.kind, e.path, e.collection, JSON.stringify(e.tags), e.note, Number(e.starred), e.updated];
}
function insert(db: Db, e: Entry) {
  db.prepare('INSERT INTO m_files_entries (name,kind,path,collection,tags,note,starred,updated,id,source,source_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(...values(e), e.id, e.source, e.source_id);
}
function remove(db: Db, id: string, updated: number) {
  if (!db.prepare('DELETE FROM m_files_entries WHERE id=? AND updated=?').run(id, updated).changes)
    throw new AppError('action_conflict');
}
function replace(db: Db, e: Entry, expected: number) {
  if (!db.prepare('UPDATE m_files_entries SET name=?,kind=?,path=?,collection=?,tags=?,note=?,starred=?,updated=? WHERE id=? AND updated=?')
    .run(...values(e), e.id, expected).changes) throw new AppError('action_conflict');
}
function change(db: Db, before: Entry, input: Partial<Entry>) {
  const updated = Math.max(Date.now(), before.updated + 1);
  replace(db, { ...before, ...input, updated }, input.updated ?? before.updated);
  return { result: { id: before.id }, undo: { before, updated } };
}
function restore(value: unknown, { db }: Context) {
  const { before, updated } = z.strictObject({ before: snapshot, updated: z.int() }).parse(value);
  replace(db, before, updated);
}
function list(db: Db, input?: z.infer<typeof search>) {
  const q = input?.q?.toLowerCase() ?? '';
  return db.prepare(`SELECT * FROM m_files_entries WHERE (? IS NULL OR kind=?) AND (? IS NULL OR collection=?)
    ORDER BY starred DESC, updated DESC, rowid DESC`)
    .all(input?.kind ?? null, input?.kind ?? null, input?.collection ?? null, input?.collection ?? null)
    .map(decode).filter(e => [e.name, e.path, e.note, ...e.tags].some(s => s.toLowerCase().includes(q)));
}
function csvCell(value: string) {
  const safe = /^[\s]*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}
export const actions = {
  'files.create': {
    schema: fields, risk: 'reversible', describe: () => '新增檔案位置',
    run(input, { db }) {
      const entry = { ...input, id: randomUUID(), updated: Date.now(), source: null, source_id: null };
      insert(db, entry);
      return { result: { id: entry.id }, undo: { id: entry.id, updated: entry.updated } };
    },
    undo(value, { db }) { const { id, updated } = target.required().parse(value); remove(db, id, updated); }
  } satisfies ModuleAction<z.infer<typeof fields>>,
  'files.edit': {
    schema: edit, risk: 'reversible', describe: () => '編輯檔案位置',
    run: (input, { db }) => change(db, get(db, input.id), input), undo: restore
  } satisfies ModuleAction<z.infer<typeof edit>>,
  'files.toggle': {
    schema: target, risk: 'reversible', describe: () => '切換檔案星號',
    run(input, { db }) {
      const before = get(db, input.id);
      return change(db, before, { ...input, starred: !before.starred });
    }, undo: restore
  } satisfies ModuleAction<z.infer<typeof target>>,
  'files.delete': {
    schema: target, risk: 'reversible', describe: () => '刪除檔案位置',
    run({ id, updated }, { db }) {
      const before = get(db, id);
      remove(db, id, updated ?? before.updated);
      return { result: { id }, undo: before };
    },
    undo(value, { db }) { insert(db, snapshot.parse(value)); }
  } satisfies ModuleAction<z.infer<typeof target>>,
  'files.list': {
    schema: search, risk: 'read', describe: () => '查詢檔案位置',
    run: (input, { db }) => ({ result: list(db, input) })
  } satisfies ModuleAction<z.infer<typeof search>>,
  'files.export': {
    schema: z.strictObject({}).nullish(), risk: 'read', describe: () => '匯出檔案位置',
    run: (_, { db }) => ({ result: { csv: [
      ['名稱','位置','連結或路徑','集合','標籤','備註','星號','更新時間'],
      ...list(db).map(e => [e.name,e.kind,e.path,e.collection,e.tags.join('，'),e.note,e.starred ? '是' : '否',new Date(e.updated).toISOString()])
    ].map(row => row.map(csvCell).join(',')).join('\r\n') } })
  } satisfies ModuleAction
};
