import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../src/core/errors.ts';
import type { Context, ModuleAction } from '../../src/core/modules.ts';

type Db = Context['db'];
const projectTable = 'm_todo_projects', taskTable = 'm_todo_tasks';
type Table = typeof projectTable | typeof taskTable;
const id = z.uuid(), name = z.string().trim().min(1).max(160).regex(/^[^\p{Cc}]+$/u);
const note = z.string().max(24000).default('');
const key = z.strictObject({ id });
const target = key.extend({ updated: z.int().optional() });
const projectFields = z.strictObject({ name, note });
const taskFields = z.strictObject({ title: name, due: z.iso.date().nullable().default(null), note });
const projectRow = projectFields.extend({ id, archived: z.union([z.literal(0), z.literal(1)]), updated: z.int() });
const taskRow = taskFields.extend({ id, project: id, done_at: z.int().nullable(), position: z.int().nonnegative(), updated: z.int() });
type Row = z.infer<typeof projectRow> | z.infer<typeof taskRow>;

function get(db: Db, table: Table, id: string) {
  const row = db.prepare('SELECT * FROM ' + table + ' WHERE id=?').get(id);
  if (!row) throw new AppError('not_found');
  return row;
}
function checkParent(db: Db, row: Row) {
  if ('project' in row) get(db, projectTable, row.project);
}
function insert(db: Db, table: Table, row: Row) {
  checkParent(db, row);
  const keys = Object.keys(row);
  db.prepare('INSERT INTO ' + table + ' (' + keys.join(',') + ') VALUES (' + keys.map(() => '?').join(',') + ')')
    .run(...Object.values(row));
}
function remove(db: Db, table: Table, id: string, updated: number) {
  if (table === projectTable && db.prepare('SELECT id FROM m_todo_tasks WHERE project=? LIMIT 1').get(id))
    throw Object.assign(new AppError('action_conflict'), { message: '請先移出或刪除專案內的所有任務。' });
  if (!db.prepare('DELETE FROM ' + table + ' WHERE id=? AND updated=?').run(id, updated).changes)
    throw new AppError('action_conflict');
}
function replace(db: Db, table: Table, row: Row, expected: number) {
  checkParent(db, row);
  const fields = Object.entries(row).filter(([key]) => key !== 'id');
  if (!db.prepare('UPDATE ' + table + ' SET ' + fields.map(([key]) => key + '=?').join(',') + ' WHERE id=? AND updated=?')
    .run(...fields.map(([,value]) => value), row.id, expected).changes) throw new AppError('action_conflict');
}
function created(db: Db, table: Table, row: Row) {
  insert(db, table, row);
  return { result: { id: row.id }, undo: { id: row.id, updated: row.updated } };
}
function undoCreate(table: Table) {
  return (value: unknown, { db }: Context) => {
    const { id, updated } = target.required().parse(value);
    remove(db, table, id, updated);
  };
}
function deletion(table: Table, schema: typeof projectRow | typeof taskRow, label: string) {
  return {
    risk: 'reversible', schema: target, describe: () => label,
    run({ id, updated }, { db }) {
      const before = schema.parse(get(db, table, id));
      remove(db, table, id, updated ?? before.updated);
      return { result: { id }, undo: before };
    },
    undo(value, { db }) { insert(db, table, schema.parse(value)); }
  } satisfies ModuleAction<z.infer<typeof target>>;
}
function change<R extends Row, I extends z.infer<typeof target>>(table: Table, snapshot: z.ZodType<R>, schema: z.ZodType<I>,
  label: string, apply: (before: R, input: I, db: Db) => R) {
  return {
    risk: 'reversible', schema, describe: () => label,
    run(input, { db }) {
      const before = snapshot.parse(get(db, table, input.id));
      const updated = Math.max(Date.now(), before.updated + 1);
      replace(db, table, { ...apply(before, input, db), updated }, input.updated ?? before.updated);
      return { result: { id: input.id }, undo: { before, updated } };
    },
    undo(value, { db }) {
      const { before, updated } = z.strictObject({ before: snapshot, updated: z.int() }).parse(value);
      replace(db, table, before, updated);
    }
  } satisfies ModuleAction<I>;
}
function next(db: Db, project: string) {
  return Number(db.prepare('SELECT coalesce(max(position),0)+1 AS n FROM m_todo_tasks WHERE project=?').get(project)?.n);
}
function detail(db: Db, id: string) {
  const project = projectRow.parse(get(db, projectTable, id));
  const tasks = db.prepare(`SELECT * FROM m_todo_tasks WHERE project=?
    ORDER BY done_at IS NOT NULL, due IS NULL, due, position, id`).all(id).map(row => taskRow.parse(row));
  return { project, tasks };
}
const createTask = taskFields.extend({ project: id });
const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' });
export const actions = {
  'todo.project.create': {
    risk: 'reversible', schema: projectFields, describe: () => '新增專案',
    run: (input, { db }) => created(db, projectTable, { ...input, id: randomUUID(), archived: 0, updated: Date.now() }),
    undo: undoCreate(projectTable)
  } satisfies ModuleAction<z.infer<typeof projectFields>>,
  'todo.project.edit': change(projectTable, projectRow, projectFields.extend(target.shape), '編輯專案',
    (p, i) => ({ ...p, name: i.name, note: i.note })),
  'todo.project.archive': change(projectTable, projectRow, target.extend({ archived: z.boolean() }), '變更專案封存狀態',
    (p, i) => ({ ...p, archived: i.archived ? 1 : 0 })),
  'todo.project.delete': deletion(projectTable, projectRow, '刪除專案'),
  'todo.task.create': {
    risk: 'reversible', schema: createTask, describe: () => '新增任務',
    run: (input, { db }) => created(db, taskTable, { ...input, id: randomUUID(), done_at: null,
      position: next(db, input.project), updated: Date.now() }),
    undo: undoCreate(taskTable)
  } satisfies ModuleAction<z.infer<typeof createTask>>,
  'todo.task.edit': change(taskTable, taskRow, taskFields.extend(target.shape), '編輯任務',
    (t, i) => ({ ...t, title: i.title, due: i.due, note: i.note })),
  'todo.task.toggle': change(taskTable, taskRow, target, '切換任務完成狀態',
    t => ({ ...t, done_at: t.done_at === null ? Date.now() : null })),
  'todo.task.move': change(taskTable, taskRow, target.extend({ project: id }), '移動任務',
    (t, i, db) => ({ ...t, project: i.project, position: next(db, i.project) })),
  'todo.task.reorder': change(taskTable, taskRow, target.extend({ position: z.int().min(0).max(2147483647) }), '調整任務順序',
    (t, i) => ({ ...t, position: i.position })),
  'todo.task.delete': deletion(taskTable, taskRow, '刪除任務'),
  'todo.overview': {
    risk: 'read', schema: z.strictObject({}).nullish(), describe: () => '查詢專案',
    run(_, { db }) {
      const today = day.format(new Date());
      return { result: { today, projects: db.prepare(`SELECT p.*, count(t.id) AS open,
        count(CASE WHEN t.due < ? THEN 1 END) AS overdue FROM m_todo_projects p
        LEFT JOIN m_todo_tasks t ON t.project=p.id AND t.done_at IS NULL GROUP BY p.id ORDER BY p.archived,p.name,p.id`).all(today) } };
    }
  } satisfies ModuleAction,
  'todo.detail': {
    risk: 'read', schema: key, describe: () => '查看專案任務',
    run: ({ id }, { db }) => ({ result: detail(db, id) })
  } satisfies ModuleAction<z.infer<typeof key>>,
  'todo.export': {
    risk: 'read', schema: key, describe: () => '匯出專案',
    run({ id }, { db }) {
      const { project, tasks } = detail(db, id);
      return { result: { markdown: ['# ' + project.name, project.archived ? '已封存' : '', project.note,
        ...tasks.map(t => ['- [' + (t.done_at === null ? ' ' : 'x') + '] ' + t.title,
          t.due && '到期日：' + t.due, t.done_at !== null && '完成時間：' + new Date(t.done_at).toISOString(),
          '順序：' + t.position, t.note].filter(Boolean).join('\n  '))].filter(Boolean).join('\n\n') } };
    }
  } satisfies ModuleAction<z.infer<typeof key>>
};
