import { randomUUID } from 'node:crypto';
import { transaction } from '../../src/db/index.ts';
import { z } from 'zod';
import type { Context, ModuleAction } from '../../src/core/modules.ts';
import { AppError } from '../../src/core/errors.ts';

export const key = z.string().regex(/^[A-Z0-9]{8}$/);
const s = z.string();
const item = z.object({
  key, version:z.int(), itemType:s, title:s, creators:z.array(s), date:s, year:s, publicationTitle:s, DOI:s,
  url:s, abstractNote:s, tags:z.array(s), collections:z.array(key), dateModified:s,
  creatorDetails:z.array(z.object({type:s,firstName:s,lastName:s,name:s})).default([]),
  dateAdded:s.default(''), fields:z.record(s,s.max(8192)).default({}),
  parentItem:s, linkMode:s, contentType:s, filename:s
});
const version = z.int().nonnegative();
const collection = z.object({key, version, name:s,parent:key.nullable().default(null)});
export const library = z.strictObject({
  userId:s.regex(/^\d{1,12}$/), baseVersion:version, version, synced:z.int(), reset:z.boolean(), auto:z.boolean().optional(),
  items:z.array(item), collections:z.array(collection), deletedItems:z.array(key), deletedCollections:z.array(key)
}).refine(v => v.version >= v.baseVersion && [...v.items,...v.collections].every(row => row.version <= v.version));
const query = z.strictObject({q:s.optional(), collection:z.union([key,z.literal('unfiled')]).optional()}).nullish();
const target = z.strictObject({key});
type Db = Context['db'];
const metaSchema = z.object({user_id:s.nullable(), library_version:version, synced:z.int(), revision:s});
function meta(db:Db) {
  const row = db.prepare('SELECT user_id,library_version,synced,revision FROM m_literature_meta WHERE id=1').get();
  return row ? metaSchema.parse(row) : null;
}
function totals(db:Db) {
  const counts = db.prepare("SELECT (SELECT count(*) FROM m_literature_items) AS total, (SELECT count(*) FROM m_literature_items WHERE json_extract(content,'$.itemType')='attachment') AS attachments").get()!;
  return {items:Number(counts.total)-Number(counts.attachments), attachments:Number(counts.attachments),
    collections:Number(db.prepare('SELECT count(*) AS n FROM m_literature_collections').get()!.n)};
}
const itemRow = z.object({key,version,content:s});
const undoSchema = z.object({revision:s, before:metaSchema.nullable(), items:z.array(itemRow), collections:z.array(collection),
  newItems:z.array(key), newCollections:z.array(key)});
function previous(db:Db, table:'items'|'collections', keys:Set<string>, reset:boolean) {
  const sql='SELECT * FROM m_literature_'+table;
  if(reset) return db.prepare(sql).all();
  const find=db.prepare(sql+' WHERE key=?');
  return Array.from(keys, key=>find.get(key)).filter(row=>row!==undefined);
}
function remove(db:Db, table:'items'|'collections', keys:string[]) {
  const del=db.prepare('DELETE FROM m_literature_'+table+' WHERE key=?');
  let count=0;
  for(const key of keys) count+=Number(del.run(key).changes);
  return count;
}
function write(db:Db, items:z.infer<typeof itemRow>[], collections:z.infer<typeof collection>[]) {
  const upsertItem=db.prepare('INSERT OR REPLACE INTO m_literature_items VALUES (?,?,?)');
  for(const row of items) upsertItem.run(row.key,row.version,row.content);
  const upsertCollection=db.prepare('INSERT OR REPLACE INTO m_literature_collections (key,version,name,parent) VALUES (?,?,?,?)');
  for(const row of collections) upsertCollection.run(row.key,row.version,row.name,row.parent);
}
function saveMeta(db:Db, value:z.infer<typeof metaSchema>|null) {
  if(value) db.prepare('INSERT OR REPLACE INTO m_literature_meta VALUES (1,?,?,?,?)')
    .run(value.user_id,value.library_version,value.synced,value.revision);
  else db.exec('DELETE FROM m_literature_meta');
}
function decode(row:Record<string,unknown>):z.infer<typeof item> {
  return {creatorDetails:[],dateAdded:'',fields:{},...JSON.parse(String(row.content))};
}
export const actions = {
  'literature.meta': {schema:z.null(),risk:'read',describe:()=>'讀取同步版本',run:(_,{db})=>({result:meta(db)})} satisfies ModuleAction<null>,
  'literature.hasdeleted': {schema:z.object({items:z.array(key),collections:z.array(key)}),risk:'read',describe:()=>'檢查本機文獻刪除紀錄',
    run(input,{db}) {
      const exists=(table:'items'|'collections')=>{
        const lookup=db.prepare('SELECT 1 FROM m_literature_'+table+' WHERE key=?');
        return input[table].some(k=>lookup.get(k));
      };
      return {result:exists('items') || exists('collections')};
    }
  } satisfies ModuleAction<{items:string[];collections:string[]}>,
  'literature.apply': {schema:library, risk:'reversible', describe:input=>input.auto?'自動同步 Zotero 文獻庫':'同步 Zotero 文獻庫',
    run(input,{db}) { return transaction(db,()=>{
      const before=meta(db), revision=randomUUID();
      if(!input.reset && (before?.user_id!==input.userId || before.library_version!==input.baseVersion)) throw new AppError('action_conflict');
      const itemKeys=input.items.map(i=>i.key), collectionKeys=input.collections.map(c=>c.key);
      const items=previous(db,'items',new Set([...itemKeys,...input.deletedItems]),input.reset);
      const collections=previous(db,'collections',new Set([...collectionKeys,...input.deletedCollections]),input.reset);
      const oldItems=new Map(items.map(i=>[i.key,Number(i.version)])), oldCollections=new Map(collections.map(c=>[c.key,Number(c.version)]));
      if(!input.reset && (input.items.some(i=>i.version<(oldItems.get(i.key)??-Infinity)) ||
        input.collections.some(c=>c.version<(oldCollections.get(c.key)??-Infinity)))) throw new AppError('action_conflict');
      const undo={before,revision,items,collections,newItems:itemKeys.filter(k=>!oldItems.has(k)),newCollections:collectionKeys.filter(k=>!oldCollections.has(k))};
      let deleted=0;
      if(input.reset) {
        const incomingItems=new Set(itemKeys), incomingCollections=new Set(collectionKeys);
        deleted=items.filter(i=>!incomingItems.has(String(i.key))).length+collections.filter(c=>!incomingCollections.has(String(c.key))).length;
        db.exec('DELETE FROM m_literature_items; DELETE FROM m_literature_collections');
      }
      write(db,input.items.map(i=>({key:i.key,version:i.version,content:JSON.stringify(i)})),input.collections);
      deleted+=remove(db,'items',input.deletedItems)+remove(db,'collections',input.deletedCollections);
      saveMeta(db,{user_id:input.userId,library_version:input.version,synced:input.synced,revision});
      return {result:{...totals(db),changed:itemKeys.length+collectionKeys.length,deleted,synced:input.synced},undo};
    }); },
    undo(value,{db}) { transaction(db,()=>{
      const prior=undoSchema.parse(value);
      if(meta(db)?.revision!==prior.revision) throw new AppError('action_conflict');
      remove(db,'items',prior.newItems);
      remove(db,'collections',prior.newCollections);
      write(db,prior.items,prior.collections);
      saveMeta(db,prior.before);
    }); }
  } satisfies ModuleAction<z.infer<typeof library>>,
  'literature.index': {schema:z.null(),risk:'read',describe:()=>'讀取文獻索引',run:(_,{db})=>({
    result:db.prepare('SELECT content FROM m_literature_items ORDER BY key').all().map(decode)
      .map(({key,version,title,creators,year,DOI,abstractNote,itemType,parentItem,contentType,filename})=>
        ({key,version,title,creators,year,DOI,abstractNote,itemType,parentItem,contentType,filename}))
  })} satisfies ModuleAction<null>,
  'literature.list': {schema:query,risk:'read',describe:()=>'搜尋文獻',run(input,{db}) {
    const q=input?.q?.trim().toLowerCase() ?? '';
    const attachments=new Map(db.prepare(`SELECT coalesce(nullif(json_extract(content,'$.parentItem'),''),key) AS parent,
      max(lower(json_extract(content,'$.contentType'))='application/pdf' OR lower(json_extract(content,'$.filename')) LIKE '%.pdf') AS pdf
      FROM m_literature_items WHERE json_extract(content,'$.itemType')='attachment' GROUP BY parent`).all().map(r=>[r.parent,r.pdf?'pdf':'file']));
    return {result:db.prepare('SELECT content FROM m_literature_items').all().map(decode)
      .filter(i=>(i.itemType!=='attachment'||!i.parentItem) && (!input?.collection || (input.collection==='unfiled' ? !i.collections.length : i.collections.includes(input.collection)))
      && [i.title,...i.creators,i.publicationTitle,...i.tags,i.DOI].some(v=>v.toLowerCase().includes(q)))
      .map(({key,title,creators,creatorDetails,year,publicationTitle,itemType,dateAdded})=>({key,title,creators,year,publicationTitle,itemType,dateAdded,
        lastNames:creatorDetails.length?creatorDetails.map(c=>c.lastName||c.name||c.firstName):creators,attachment:attachments.get(key)??'none'}))};
  }} satisfies ModuleAction<z.infer<typeof query>>,
  'literature.detail': {schema:target,risk:'read',describe:()=>'讀取文獻',run(input,{db}) {
    const row=db.prepare('SELECT content FROM m_literature_items WHERE key=?').get(input.key);
    if(!row) throw new AppError('not_found');
    const item=decode(row);
    const attachments=db.prepare(`SELECT content FROM m_literature_items WHERE rowid IN (
      SELECT rowid FROM m_literature_items WHERE json_extract(content,'$.itemType')='attachment' AND json_extract(content,'$.parentItem')=?
      UNION SELECT rowid FROM m_literature_items WHERE json_extract(content,'$.itemType')='attachment' AND key=?) ORDER BY rowid`).all(item.key,item.key).map(decode);
    const find=db.prepare('SELECT name FROM m_literature_collections WHERE key=?');
    return {result:{item,attachments,collections:item.collections.flatMap(k=>find.get(k)?.name ?? []).map(String)}};
  }} satisfies ModuleAction<z.infer<typeof target>>,
  'literature.collections': {schema:z.null(),risk:'read',describe:()=>'讀取文獻分類',run(_,{db}) {
    const {items:count,attachments}=totals(db);
    const counts=new Map<string,number>();
    let total=0,unfiled=0;
    for(const row of db.prepare(`SELECT json_extract(content,'$.collections') AS memberships,count(*) AS n FROM m_literature_items
      WHERE json_extract(content,'$.itemType')!='attachment' OR coalesce(json_extract(content,'$.parentItem'),'')='' GROUP BY memberships`).all()) {
      const keys:string[]=JSON.parse(String(row.memberships))??[], n=Number(row.n);
      total+=n;
      if(!keys.length) unfiled+=n;
      for(const key of keys) counts.set(key,(counts.get(key)??0)+n);
    }
    const collections=db.prepare('SELECT key,name,parent FROM m_literature_collections ORDER BY name,key').all()
      .map(c=>({...c,count:counts.get(String(c.key))??0}));
    return {result:{collections,total,unfiled,synced:meta(db)?.synced ?? 0,count,attachments}};
  }} satisfies ModuleAction<null>
};
