import { setImmediate as yieldTurn } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { logFailure } from './errors.ts';
import { sha256, transaction, type DatabaseSync } from '../db/index.ts';
import type { Gateway } from './gateway.ts';
import { extractPdf } from './rag-pdf.ts';
import { paper } from './rag-schema.ts';
import { z } from 'zod';

const cjk=/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
export function tokens(text:string) {
  const joined=text.normalize('NFKC').toLowerCase().replace(/\u00ad/gu,'')
    .replace(/(?<=\p{Script=Latin})-[^\S\r\n]*\r?\n\s*(?=\p{Script=Latin})/gu,'')
    .replace(/(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])\s+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu,'');
  const separated=joined.replace(cjk,' $& ');
  return (separated.match(/[\p{L}\p{N}]+/gu)??[]).flatMap(word=>{
    const chars=Array.from(word);
    return chars.length>1 && /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(word)
      ? chars.slice(1).map((v,i)=>chars[i]+v) : [word];
  });
}
const clipped=(limit:number)=>z.string().transform(s=>s.slice(0,limit));
const record=paper.extend({version:z.int(),title:clipped(4000),creators:z.array(clipped(500)).transform(a=>a.slice(0,512)),
  year:clipped(20),DOI:clipped(512),abstractNote:clipped(60000),itemType:clipped(100),parentItem:clipped(8),contentType:clipped(200),filename:clipped(1024)});
type Attachment={key:string,version:number};
type Indexed=Attachment & {status:'ready'|'no_text'|'failed',tokenizer?:number};
export type Passage=z.infer<typeof paper>&{page:number|null,text:string,attachment:string|null};
export class RagIndex {
  db:DatabaseSync; gateway:Gateway; file:(key:string)=>Promise<{data:Uint8Array}>;
  private refreshQueue=Promise.resolve();
  private work?:Promise<void>;
  private enabled:()=>boolean;
  private stopped=false;
  private requested=false;
  constructor(db:DatabaseSync,gateway:Gateway,file:RagIndex['file'],enabled:()=>boolean) {
    this.db=db;this.gateway=gateway;this.file=file;this.enabled=enabled;
  }
  private clear(key:string,keep?:string[],prepare=this.db.prepare.bind(this.db)) {
    const where=' WHERE key=?'+(keep?' AND attachment IS NOT NULL AND attachment NOT IN (SELECT value FROM json_each(?))':'');
    const args=keep?[key,JSON.stringify(keep)]:[key];
    prepare('DELETE FROM rag_fts WHERE rowid IN (SELECT id FROM rag_chunks'+where+')').run(...args);
    prepare('DELETE FROM rag_chunks'+where).run(...args);
  }
  private chunk(key:string,attachment:string|null,page:number|null,text:string,prepare=this.db.prepare.bind(this.db)) {
    if(!text.trim()) return;
    const {lastInsertRowid}=prepare('INSERT INTO rag_chunks(key,attachment,page,text) VALUES (?,?,?,?)').run(key,attachment,page,text);
    prepare('INSERT INTO rag_fts(rowid,tokens) VALUES (?,?)').run(lastInsertRowid,tokens(text).join(' '));
  }
  refresh(keys:string[],retry=false) {
    const work=this.refreshQueue.then(()=>this.refreshLibrary(keys,retry));
    this.refreshQueue=work.catch(()=>{});
    return work;
  }
  private async batches<T>(rows:T[],apply:(row:T)=>void) {
    for(let i=0;i<rows.length;i+=200) {
      if(i) await yieldTurn();
      if(this.stopped || !this.db.isOpen) return;
      transaction(this.db,()=>rows.slice(i,i+200).forEach(apply));
    }
  }
  private async refreshLibrary(keys:string[],retry:boolean) {
    if(this.stopped || !this.db.isOpen) return;
    const linked=new Set(keys);
    const other=this.db.prepare('SELECT 1 FROM rag_documents WHERE wanted=1 AND key NOT IN (SELECT value FROM json_each(?)) LIMIT 1').get(JSON.stringify(keys));
    if(other) {
      const topics:{id:string,literatureCount:number}[]=await this.gateway.read('research.list');
      for(const topic of topics) if(topic.literatureCount) {
        const detail=await this.gateway.read('research.detail',{id:topic.id});
        for(const p of detail.literature) linked.add(p.key);
      }
    }
    const rows=z.array(record).parse(await this.gateway.read('literature.index'));
    const live=new Set<string>(),attachments=new Map<string,Attachment[]>();
    for(const a of rows) if(a.itemType==='attachment' && (a.contentType==='application/pdf'||(!a.contentType && /\.pdf$/i.test(a.filename)))) {
      const list=attachments.get(a.parentItem||a.key)??[]; list.push({key:a.key,version:a.version}); attachments.set(a.parentItem||a.key,list);
    }
    const statements=new Map<string,ReturnType<DatabaseSync['prepare']>>();
    const prepare=(sql:string)=>{
      let statement=statements.get(sql);
      if(!statement) {
        statement=this.db.prepare(sql);
        statements.set(sql,statement);
      }
      return statement;
    };
    await this.batches(rows.filter(row=>row.itemType!=='attachment'||!row.parentItem),row=>{
      const {key,title,creators,year,DOI}=row, meta=JSON.stringify({key,title,creators,year,DOI});
      live.add(key);
      const manifest=attachments.get(key)??[],files=JSON.stringify(manifest);
      const abstract=[title,creators.join(', '),year,DOI,row.abstractNote].join('\n').slice(0,60000);
      const hash=sha256(JSON.stringify([2,meta,abstract])), prior=prepare('SELECT * FROM rag_documents WHERE key=?').get(key);
      const wanted=linked.has(key);
      const previous:Indexed[]=JSON.parse(String(prior?.indexed??'[]'));
      const indexed=previous.filter(a=>manifest.some(f=>f.key===a.key && f.version===a.version)
        && !(wanted && a.status==='ready' && a.tokenizer!==2)
        && !(retry && keys.includes(key) && a.status==='failed'));
      let status=String(prior?.status??'metadata');
      if(!manifest.length) status='no_pdf';
      else if(!wanted && (prior?.attachments!==files || status==='pending')) status='metadata';
      else if(wanted && (prior?.attachments!==files || indexed.length<previous.length || status==='metadata' || retry && keys.includes(key) && status==='failed')) status='pending';
      if(prior?.hash===hash && prior.attachments===files && prior.status===status && prior.wanted===Number(wanted) && previous.length===indexed.length) return;
      prepare('INSERT INTO rag_documents VALUES (?,?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET hash=excluded.hash,paper=excluded.paper,attachments=excluded.attachments,status=excluded.status,wanted=excluded.wanted,indexed=excluded.indexed')
        .run(key,hash,meta,files,status,Number(wanted),JSON.stringify(indexed));
      if(prior?.attachments!==files || indexed.length!==previous.length) this.clear(key,indexed.map(a=>a.key),prepare);
      if(prior?.hash!==hash) {
        const old=prepare('SELECT id FROM rag_chunks WHERE key=? AND attachment IS NULL').get(key);
        if(old) {prepare('DELETE FROM rag_fts WHERE rowid=?').run(old.id);prepare('DELETE FROM rag_chunks WHERE id=?').run(old.id);}
        this.chunk(key,null,null,abstract,prepare);
      }
    });
    if(this.stopped || !this.db.isOpen) return;
    const removed=prepare('SELECT key FROM rag_documents').all().filter(row=>!live.has(String(row.key)));
    await this.batches(removed,row=>{
      this.clear(String(row.key),undefined,prepare);prepare('DELETE FROM rag_documents WHERE key=?').run(row.key);
    });
    this.start();
  }
  start() {
    if(this.stopped || !this.db.isOpen || !this.enabled()) return;
    this.requested=true;
    if(!this.work) this.work=Promise.resolve().then(async()=>{
      try {
        while(this.requested && !this.stopped) {
          this.requested=false;
          await this.drain();
        }
      } finally {this.work=undefined;}
    }).catch(()=>{if(this.db.isOpen) logFailure('research_index_failed',randomUUID());});
  }
  async stop() { this.stopped=true; await Promise.all([this.work,this.refreshQueue]); }
  private async drain() {
    while(!this.stopped && this.db.isOpen && this.enabled()) {
      const doc=this.db.prepare("SELECT key,attachments,indexed FROM rag_documents WHERE status='pending' LIMIT 1").get();
      if(!doc) return;
      const indexed:Indexed[]=JSON.parse(String(doc.indexed));
      const manifest:Attachment[]=JSON.parse(String(doc.attachments));
      const next=manifest.find(a=>!indexed.some(i=>i.key===a.key && i.version===a.version));
      let pages:string[]=[];
      if(next) {
        let status:Indexed['status']='failed';
        try {
          const {data}=await this.file(next.key);
          if(this.stopped || !this.db.isOpen) return;
          pages=await extractPdf(data);
          status=pages.some(p=>p.trim())?'ready':'no_text';
        } catch {}
        indexed.push({...next,status,tokenizer:2});
      }
      if(this.stopped || !this.db.isOpen || !this.enabled()) return;
      transaction(this.db,()=>{
        let status='pending';
        if(indexed.length===manifest.length) status=indexed.some(a=>a.status==='ready')?'ready':indexed.some(a=>a.status==='failed')?'failed':'no_text';
        const changed=this.db.prepare("UPDATE rag_documents SET status=?,indexed=? WHERE key=? AND attachments=? AND indexed=? AND status='pending'")
          .run(status,JSON.stringify(indexed),doc.key,doc.attachments,doc.indexed);
        if(!changed.changes || !next) return;
        this.clear(String(doc.key),indexed.filter(a=>a.key!==next.key).map(a=>a.key));
        pages.forEach((p,i)=>{
          for(let pos=0;pos<p.length;pos+=1050) {
            this.chunk(String(doc.key),next.key,i+1,p.slice(pos,pos+1200));
            if(pos+1200>=p.length) break;
          }
        });
      });
    }
  }
  search(terms:string[],keys:string[]|null) {
    const query=[...new Set(terms.flatMap(tokens))].slice(0,256).map(t=>'"'+t+'"').join(' OR ');
    if((!query && !keys) || keys?.length===0) return [];
    const where=keys?' AND c.key IN (SELECT value FROM json_each(?))':'';
    const rows=this.db.prepare(`WITH hits AS MATERIALIZED (
      SELECT c.id,c.key,rank AS score FROM rag_fts JOIN rag_chunks c ON c.id=rag_fts.rowid WHERE rag_fts MATCH ?`+where+`
    ), ranked AS (SELECT *,row_number() OVER (PARTITION BY key ORDER BY score,id) AS position FROM hits)
    , candidates AS (
      SELECT id,score,min(position,3) AS priority FROM ranked `+(keys?`
      UNION ALL SELECT c.id,0,1.5 FROM rag_chunks c WHERE c.attachment IS NULL
        AND c.key IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM hits WHERE hits.key=c.key)`:'WHERE position<=4')+`
    ) SELECT d.paper,c.text,c.page,c.attachment FROM candidates JOIN rag_chunks c ON c.id=candidates.id
      JOIN rag_documents d ON d.key=c.key `+(keys?'ORDER BY priority,score,c.id':'ORDER BY score,c.id')+' LIMIT 40')
      .all(query||'""',...(keys?[JSON.stringify(keys),JSON.stringify(keys)]:[]));
    const passages:Passage[]=[];
    let left=60000;
    for(const [i,row] of rows.entries()) {
      const budget=left-(rows.length-i-1)*1200;
      const text=String(row.text).slice(0,budget);
      passages.push({...JSON.parse(String(row.paper)),text,page:row.page,attachment:row.attachment});
      left-=text.length;
    }
    return passages;
  }
}
