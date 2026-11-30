import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../src/core/errors.ts';
import type { Context, ModuleAction } from '../../src/core/modules.ts';

import { note, paper } from '../../src/core/rag-schema.ts';

const title = z.string().trim().min(1).max(160).regex(/^[^\p{Cc}]+$/u);
const status = z.enum(['進行中', '暫停', '完成']);
const topic = z.strictObject({ title, question: z.string().trim().min(1).max(12000),
  status: status.default('進行中'), conclusion: z.string().trim().max(12000).default(''),
  tags: z.array(title.max(40).regex(/^[^,，]+$/)).max(20).default([]) });
const source = z.strictObject({ title, url: z.union([z.literal(''), z.url({ protocol: /^https?$/ }).max(2048)]).default(''),
  author: z.string().trim().max(160).default(''), summary: z.string().trim().max(4000).default(''),
  reliability: z.enum(['未評估', '可信', '存疑']).default('未評估') });
const finding = z.strictObject({ text: z.string().trim().min(1).max(12000),
  sourceIds: z.array(z.uuid()).refine(ids => new Set(ids).size === ids.length).default([]) });
const id = z.strictObject({ id: z.uuid() });
const target = id.extend({ updated: z.int() });
const child = target.extend({ childId: z.uuid() });
const content = topic.extend({
  literature:z.array(paper).max(100).default([]),
  notes:z.array(note.extend({id:z.uuid(),created:z.int(),updated:z.int()})).default([]),
  sources: z.array(source.extend({ id: z.uuid(), added: z.int() })),
  findings: z.array(finding.extend({ id: z.uuid(), created: z.int(), updated: z.int() }))
});
const snapshot = content.extend(target.shape);
type Topic = z.infer<typeof snapshot>;
type Db = Context['db'];
function conflict(): never { throw new AppError('action_conflict'); }
function decode(row: Record<string, unknown> | undefined) {
  if (!row) throw new AppError('not_found');
  return snapshot.parse({ ...JSON.parse(String(row.content)), id: row.id, updated: row.updated });
}
function get(db: Db, key: string) {
  return decode(db.prepare('SELECT * FROM m_research_topics WHERE id=?').get(key));
}
function insert(db: Db, { id, updated, ...data }: Topic) {
  if (!db.prepare('INSERT INTO m_research_topics VALUES (?,?,?) ON CONFLICT(id) DO NOTHING')
    .run(id, updated, JSON.stringify(data)).changes) conflict();
}
function replace(db: Db, { id, updated, ...data }: Topic, expected: number) {
  if (!db.prepare('UPDATE m_research_topics SET content=?,updated=? WHERE id=? AND updated=?')
    .run(JSON.stringify(data), updated, id, expected).changes) conflict();
}
function remove(db: Db, key: z.infer<typeof target>) {
  if (!db.prepare('DELETE FROM m_research_topics WHERE id=? AND updated=?').run(key.id, key.updated).changes) conflict();
}
function change<T extends z.infer<typeof target>>(schema: z.ZodType<T>, label: string,
  apply: (value: Topic, input: T) => void) {
  return { schema, risk: 'reversible', describe: () => label,
    run(input, { db }) {
      const before = get(db, input.id);
      if (before.updated !== input.updated) conflict();
      const next = structuredClone(before);
      next.updated = Math.max(Date.now(), before.updated + 1);
      apply(next, input);
      replace(db, next, before.updated);
      return { result: { id: next.id }, undo: { before, updated: next.updated } };
    },
    undo(value, { db }) {
      const { before, updated } = z.strictObject({ before: snapshot, updated: z.int() }).parse(value);
      replace(db, before, updated);
    }
  } satisfies ModuleAction<T>;
}
function index(rows: { id: string }[], key: string) {
  const position = rows.findIndex(row => row.id === key);
  if (position < 0) throw new AppError('not_found');
  return position;
}
function references(t: Topic, ids: string[]) {
  if (ids.some(id => !t.sources.some(s => s.id === id))) throw new AppError('invalid_input');
}
const search = z.strictObject({ q: z.string().trim().max(160).optional(), status: status.optional() }).nullish();
export const actions = {
  'research.topic.create': { schema: topic, risk: 'reversible', describe: () => '新增研究主題',
    run(input, { db }) {
      const key = { id: randomUUID(), updated: Date.now() };
      insert(db, { ...input, ...key, sources: [], findings: [], literature: [], notes: [] });
      return { result: key, undo: key };
    }, undo(value, { db }) { remove(db, target.parse(value)); }
  } satisfies ModuleAction<z.infer<typeof topic>>,
  'research.topic.edit': change(topic.extend(target.shape), '編輯研究主題', (t, { id, updated, ...fields }) => Object.assign(t, fields)),
  'research.topic.delete': { schema: target, risk: 'reversible', describe: () => '刪除研究主題',
    run(input, { db }) {
      const before = get(db, input.id);
      remove(db, input);
      return { result: { id: input.id }, undo: before };
    }, undo(value, { db }) { insert(db, snapshot.parse(value)); }
  } satisfies ModuleAction<z.infer<typeof target>>,
  'research.literature.add': change(target.extend({papers:z.array(paper).min(1).max(50).refine(rows=>new Set(rows.map(p=>p.key)).size===rows.length)}), '加入文獻', (t,{papers})=>{
    if(t.literature.length+papers.length>100 || papers.some(p=>t.literature.some(existing=>existing.key===p.key))) conflict();
    t.literature.push(...papers);
  }),
  'research.literature.remove': change(target.extend({key:paper.shape.key}), '移除文獻', (t,{key})=>{
    const at=t.literature.findIndex(p=>p.key===key);
    if(at<0) throw new AppError('not_found');
    t.literature.splice(at,1);
  }),
  'research.note.add': change(target.extend({note}), '新增研究筆記', (t,{note})=>{
    t.notes.push({...note,id:randomUUID(),created:t.updated,updated:t.updated});
  }),
  'research.note.edit': change(child.extend({title,texts:z.array(z.array(z.string().trim().min(1).max(8000)).max(80)).max(40)}),
    '編輯研究筆記',(t,{childId,title,texts})=>{
      const n=t.notes[index(t.notes,childId)];
      if(texts.length!==n.sections.length || texts.some((row,i)=>row.length!==n.sections[i].items.length)) conflict();
      n.title=title; n.updated=t.updated;
      n.sections.forEach((s,i)=>s.items.forEach((item,j)=>{item.text=texts[i][j];}));
    }),
  'research.note.delete': change(child,'刪除研究筆記',(t,{childId})=>{t.notes.splice(index(t.notes,childId),1);}),
  'research.source.add': change(source.extend(target.shape), '新增來源', (t, { id, updated, ...fields }) => {
    t.sources.push({ ...fields, id: randomUUID(), added: t.updated });
  }),
  'research.source.edit': change(source.extend(child.shape), '編輯來源', (t, { childId, id, updated, ...fields }) => {
    Object.assign(t.sources[index(t.sources, childId)]!, fields);
  }),
  'research.source.delete': change(child, '刪除來源', (t, { childId }) => {
    t.sources.splice(index(t.sources, childId), 1);
    for (const f of t.findings) if (f.sourceIds.includes(childId)) {
      f.sourceIds = f.sourceIds.filter(id => id !== childId);
      f.updated = t.updated;
    }
  }),
  'research.finding.add': change(finding.extend(target.shape), '新增研究發現', (t, { text, sourceIds }) => {
    references(t, sourceIds);
    t.findings.push({ id: randomUUID(), text, sourceIds, created: t.updated, updated: t.updated });
  }),
  'research.finding.edit': change(finding.extend(child.shape), '編輯研究發現', (t, { childId, text, sourceIds }) => {
    references(t, sourceIds);
    Object.assign(t.findings[index(t.findings, childId)]!, { text, sourceIds, updated: t.updated });
  }),
  'research.finding.delete': change(child, '刪除研究發現', (t, { childId }) => {
    t.findings.splice(index(t.findings, childId), 1);
  }),
  'research.list': { schema: search, risk: 'read', describe: () => '查詢研究主題',
    run(input, { db }) {
      const q = input?.q?.toLowerCase() ?? '';
      const result = db.prepare('SELECT * FROM m_research_topics ORDER BY updated DESC, id').all().map(decode)
        .filter(t => (!input?.status || t.status === input.status) &&
          [t.title, t.question, t.conclusion, ...t.tags].some(s => s.toLowerCase().includes(q)))
        .map(({ sources, findings, literature, notes, ...t }) => ({ ...t, literatureCount: literature.length, noteCount: notes.length, sourceCount: sources.length, findingCount: findings.length }));
      return { result };
    }
  } satisfies ModuleAction<z.infer<typeof search>>,
  'research.detail': { schema: id, risk: 'read', describe: () => '讀取研究主題',
    run: (input, { db }) => ({ result: get(db, input.id) })
  } satisfies ModuleAction<z.infer<typeof id>>,
  'research.export': { schema: id, risk: 'read', describe: () => '匯出研究主題',
    run(input, { db }) {
      const t = get(db, input.id);
      const sources = t.sources.map((s, i) => [
        (i + 1) + '. ' + s.title, s.url, s.author, new Date(s.added).toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' }),
        s.reliability, s.summary
      ].filter(Boolean).join(' · '));
      const bibliography=new Map(t.literature.map(p=>[p.key,[p.title,...p.creators,p.year,p.DOI].filter(Boolean).join(' · ')]));
      const notes=t.notes.flatMap(n=>['### '+n.title,...n.sections.flatMap(s=>['#### '+s.heading,...s.items.map(i=>{
        const citations=i.citations.map(c=>{
          if(!bibliography.has(c.key)) bibliography.set(c.key,[c.title,...c.creators,c.year].filter(Boolean).join(' · '));
          return [c.title,c.year,c.page && 'p. '+c.page,c.quote,c.verified?'原句已核對':'原句未核對'].filter(Boolean).join(' · ');
        });
        return [(i.basis==='inference'?'推論：':'')+i.text,...citations].join('\n');
      })])]);
      const findings = t.findings.map(f => '- ' + [f.text, ...f.sourceIds.map(key => '[' + (index(t.sources, key) + 1) + ']')].join(' '));
      return { result: { markdown: ['# ' + t.title, [t.status, ...t.tags].join(' · '), '## 研究問題', t.question,
        ...(notes.length?['## 筆記',...notes]:[]), ...(bibliography.size?['## 參考文獻',...bibliography.values()]:[]),
        '## 來源', sources.join('\n'), '## 研究發現', findings.join('\n'), '## 結論', t.conclusion].join('\n\n') } };
    }
  } satisfies ModuleAction<z.infer<typeof id>>
};
