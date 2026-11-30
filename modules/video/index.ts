import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import { AppError } from '../../src/core/errors.ts';
import type { Context, ModuleAction } from '../../src/core/modules.ts';

type Db = Context['db'];
const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}]+$/u);
const note = z.string().max(8000).default('');
const fields = z.strictObject({
  title: line(200), channel: line(200).or(z.literal('')).default(''),
  link: z.string().max(2048).regex(/^https?:\/\/[^\s\p{Cc}]+$/iu).pipe(z.url({ protocol: /^https?$/ })),
  duration: z.int().positive().nullable().default(null),
  tags: z.array(line(40).regex(/^[^,，]+$/)).max(20).default([]), rating: z.int().min(1).max(5).nullable().default(null), note
});
const collection = z.strictObject({ name: line(200), note });
const target = z.strictObject({ id: z.uuid(), updated: z.int().optional() });
const member = target.extend({ video: z.uuid() });
const state = z.enum(['想看','看到一半','看完']);
const log = target.extend({ date: z.iso.date().optional(), note });
const today = () => new Date(Date.now()+28800000).toISOString().slice(0,10);
function youtubeId(link:string) {
  const url = new URL(link);
  let id;
  if (url.hostname === 'youtu.be') id = url.pathname.slice(1);
  else if (['youtube.com','www.youtube.com','m.youtube.com'].includes(url.hostname)) {
    if (url.pathname === '/watch') id = url.searchParams.get('v');
    else if (url.pathname.startsWith('/shorts/')) id = url.pathname.slice(8);
  }
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}
const empty = z.strictObject({}).nullish();
const table = z.enum(['videos','logs','collections']);
type Table = z.infer<typeof table>;
const columns = {
  videos: ['id','updated','title','channel','duration','youtube_id','added','link','tags','rating','note','state','position','source','source_id'],
  logs: ['id','updated','video','original_video','title','date','note'],
  collections: ['id','updated','name','note','videos']
};
type Row = Record<string, string | number | null> & {id:string; updated:number};
type Change = { table:Table; id:string; before:Row|null; updated:number|null };
function conflict(): never { throw new AppError('action_conflict'); }
function get(db:Db, table:Table, {id,updated}:z.infer<typeof target>) {
  const row = db.prepare('SELECT * FROM m_video_'+table+' WHERE id=?').get(id) as Row|undefined;
  if (!row) throw new AppError('not_found');
  if (updated !== undefined && updated !== row.updated) conflict();
  return row;
}
function insert(db:Db, table:Table, row:Row) {
  const keys = columns[table];
  db.prepare('INSERT INTO m_video_'+table+' ('+keys.join(',')+') VALUES ('+keys.map(()=>'?').join(',')+')')
    .run(...keys.map(k=>row[k] as SQLInputValue));
}
function atomic<T>(db:Db, run:()=>T) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = run(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function ids(row:Row):string[] { return JSON.parse(String(row.videos)); }
function collections(db:Db) { return db.prepare('SELECT * FROM m_video_collections ORDER BY name,id').all() as Row[]; }
function write<T>(schema:z.ZodType<T>, label:string, run:(input:T, db:Db,
  save:(table:Table, before:Row|null, patch:Record<string,string|number|null>|null)=>string)=>string) {
  return { schema, risk:'reversible', describe:()=>label,
    run(input,{db}) { return atomic(db,()=>{
      const undo:Change[] = [];
      const id = run(input,db,(table,before,patch)=>{
        const id = before?.id ?? randomUUID();
        const updated = Math.max(Date.now(), (before?.updated ?? 0)+1);
        if (!patch) db.prepare('DELETE FROM m_video_'+table+' WHERE id=?').run(id);
        else if (!before) insert(db,table,{...patch,id,updated});
        else {
          const keys = Object.keys(patch);
          db.prepare('UPDATE m_video_'+table+' SET updated=?'+keys.map(k=>','+k+'=?').join('')+' WHERE id=?')
            .run(updated,...keys.map(k=>patch[k]!),id);
        }
        undo.push({table,id,before,updated:patch ? updated : null});
        return id;
      });
      return {result:{id},undo};
    }); },
    undo(value,{db}) { atomic(db,()=>{
      for (const change of (value as Change[]).slice().reverse()) {
        const {id,before,updated} = change;
        const name = table.parse(change.table);
        const current = db.prepare('SELECT updated FROM m_video_'+name+' WHERE id=?').get(id);
        if ((current?.updated ?? null) !== updated) conflict();
        const requiredVideos = name === 'collections' && before ? ids(before) :
          name === 'logs' && before?.video ? [String(before.video)] : [];
        for (const id of requiredVideos) {
          if (!db.prepare('SELECT id FROM m_video_videos WHERE id=?').get(id)) conflict();
        }
        if (name==='videos' && !before && (collections(db).some(p=>ids(p).includes(id)) ||
          db.prepare('SELECT id FROM m_video_logs WHERE video=? LIMIT 1').get(id))) conflict();
        if (before && current) {
          const keys = columns[name].filter(k=>k!=='id');
          db.prepare('UPDATE m_video_'+name+' SET '+keys.map(k=>k+'=?').join(',')+' WHERE id=?').run(...keys.map(k=>before[k]!),id);
        } else if (before) insert(db,name,before);
        else db.prepare('DELETE FROM m_video_'+name+' WHERE id=?').run(id);
      }
    }); }
  } satisfies ModuleAction<T>;
}
function read<T>(schema:z.ZodType<T>,label:string,run:(input:T,db:Db)=>unknown) {
  return {schema,risk:'read',describe:()=>label,run:(input,{db})=>({result:run(input,db)})} satisfies ModuleAction<T>;
}
const filters = z.strictObject({q:z.string().max(200).optional(),state:state.optional(),tag:line(40).optional(),channel:line(200).optional()});
function library(db:Db, filter?:z.infer<typeof filters>|null) {
  const rows = db.prepare(`SELECT * FROM m_video_videos ORDER BY CASE state WHEN '看到一半' THEN 0 WHEN '想看' THEN 1 ELSE 2 END, updated DESC,id`).all() as Row[];
  const query = filter?.q?.toLowerCase();
  return rows.flatMap(row=>{
    const tags = JSON.parse(String(row.tags)) as string[];
    if (filter?.state && row.state !== filter.state || filter?.tag && !tags.includes(filter.tag) ||
        filter?.channel && row.channel !== filter.channel) return [];
    if (query && ![row.title,row.channel,row.note,...tags].some(s=>String(s).toLowerCase().includes(query))) return [];
    return [{...row,tags}];
  });
}
function csv(rows:unknown[][]) {
  return rows.map(row=>row.map(v=>{
    const s=String(v??'');
    return '"'+(/^[\s]*[=+@-]|^[\t\r\n]/.test(s)?"'":'')+s.replaceAll('"','""')+'"';
  }).join(',')).join('\r\n');
}
const listFields = (f:z.infer<typeof fields>)=>({...f,youtube_id:youtubeId(f.link),tags:JSON.stringify(f.tags)});
export const actions = {
  'video.create':write(fields,'新增影片',(f,db,save)=>save('videos',null,{...listFields(f),added:Date.now(),state:'想看',position:null,source:null,source_id:null})),
  'video.edit':write(fields.extend(target.shape),'編輯影片',({id,updated,...f},db,save)=>save('videos',get(db,'videos',{id,updated}),listFields(f))),
  'video.set-state':write(target.extend({state,position:z.int().nonnegative().nullable().default(null)}).refine(
    t=>t.position===null || t.state==='看到一半'),'更新觀看狀態',(t,db,save)=>{
    const row=get(db,'videos',t);
    if(t.state==='看完' && row.state!=='看完')
      save('logs',null,{video:t.id,original_video:t.id,title:row.title,date:today(),note:''});
    return save('videos',row,{state:t.state,position:t.position});
  }),
  'video.delete':write(target,'刪除影片',(t,db,save)=>{
    const row=get(db,'videos',t);
    for (const p of collections(db)) if (ids(p).includes(t.id))
      save('collections',p,{videos:JSON.stringify(ids(p).filter(id=>id!==t.id))});
    for (const log of db.prepare('SELECT * FROM m_video_logs WHERE video=?').all(t.id) as Row[])
      save('logs',log,{video:null,title:row.title});
    return save('videos',row,null);
  }),
  'video.log.add':write(log,'記錄觀看',({id,updated,date,note},db,save)=>{
    const row=get(db,'videos',{id,updated});
    return save('logs',null,{video:id,original_video:id,title:row.title,date:date ?? today(),note});
  }),
  'video.log.delete':write(target,'刪除觀看紀錄',(t,db,save)=>save('logs',get(db,'logs',t),null)),
  'video.collection.create':write(collection,'新增收藏清單',(p,db,save)=>save('collections',null,{...p,videos:'[]'})),
  'video.collection.edit':write(collection.extend(target.shape),'編輯收藏清單',({id,updated,...p},db,save)=>save('collections',get(db,'collections',{id,updated}),p)),
  'video.collection.delete':write(target,'刪除收藏清單',(t,db,save)=>save('collections',get(db,'collections',t),null)),
  'video.collection.add':write(member,'加入收藏清單',(t,db,save)=>{
    const p=get(db,'collections',t), videos=ids(p);
    get(db,'videos',{id:t.video});
    if (videos.includes(t.video)) conflict();
    return save('collections',p,{videos:JSON.stringify([...videos,t.video])});
  }),
  'video.collection.remove':write(member,'從收藏清單移除',(t,db,save)=>{
    const p=get(db,'collections',t), videos=ids(p);
    if (!videos.includes(t.video)) conflict();
    return save('collections',p,{videos:JSON.stringify(videos.filter(id=>id!==t.video))});
  }),
  'video.collection.move':write(member.extend({direction:z.enum(['up','down'])}),'調整順序',(t,db,save)=>{
    const p=get(db,'collections',t), videos=ids(p), i=videos.indexOf(t.video), j=i+(t.direction==='up'?-1:1);
    if(i<0 || j<0 || j>=videos.length) conflict();
    [videos[i],videos[j]]=[videos[j],videos[i]];
    return save('collections',p,{videos:JSON.stringify(videos)});
  }),
  'video.search':read(filters.nullish(),'搜尋影片',(f,db)=>library(db,f)),
  'video.collection.detail':read(target.pick({id:true}),'讀取收藏清單',(t,db)=>{
    const p=get(db,'collections',t);
    return {...p,videos:ids(p)};
  }),
  'video.home':read(empty,'影片首頁',(_,db)=>({
    videos:library(db),logs:db.prepare('SELECT * FROM m_video_logs ORDER BY date DESC,rowid DESC').all(),
    collections:collections(db).map(p=>({...p,videos:ids(p)}))
  })),
  'video.export':read(z.strictObject({kind:table.default('videos')}).nullish(),'匯出 CSV',(f,db)=>{
    const kind=f?.kind ?? 'videos', keys=columns[kind];
    const rows=db.prepare('SELECT * FROM m_video_'+kind+' ORDER BY rowid').all();
    return {csv:csv([keys,...rows.map(row=>keys.map(k=>row[k]))])};
  })
};
