import { verify } from '../src/core/research-rag.ts';
import { tokens } from '../src/core/rag-index.ts';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { createAgent,owner } from '../src/core/agents.ts';
import { openRuntime } from '../src/core/runtime.ts';
import { openDb, migrate, sha256 } from '../src/db/index.ts';
import { migrations } from '../src/db/migrations.ts';
import { extractPdf } from '../src/core/rag-pdf.ts';
import { enroll,harness } from './fixtures/harness.ts';

function pdf(lines:string[]) {
  const objects=['<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count '+lines.length+' /Kids ['+lines.map((_,i)=>(4+i*2)+' 0 R').join(' ')+'] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  for(const line of lines) {
    const stream=line?'BT /F 12 Tf 30 100 Td ('+line+') Tj ET':'';
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F 3 0 R >> >> /Contents '+(objects.length+2)+' 0 R >>',
      '<< /Length '+stream.length+' >>\nstream\n'+stream+'\nendstream');
  }
  let body='%PDF-1.4\n';const offsets=[0];
  objects.forEach((s,i)=>{offsets.push(body.length);body+=(i+1)+' 0 obj\n'+s+'\nendobj\n';});
  const xref=body.length;
  return Buffer.from(body+'xref\n0 '+offsets.length+'\n0000000000 65535 f \n'+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+
    'trailer\n<< /Size '+offsets.length+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF');
}
test('PDF extraction keeps page boundaries, empty pages and damaged-file failures',async()=>{
  assert.deepEqual((await extractPdf(pdf(['First','Second']))).map(s=>s.trim()),['First','Second']);
  assert.deepEqual(await extractPdf(pdf([''])),['']);
  await assert.rejects(extractPdf(Buffer.from('damaged')));
});

const book={key:'BOOK0001',version:1,title:'測量工具',creators:['陳'],year:'2025',DOI:'',date:'',tags:[],collections:[],dateModified:'',
  publicationTitle:'',url:'',abstractNote:'評估信度與Ｔ檢定。 Researchers used inter-\nnational methods.',itemType:'book',parentItem:'',linkMode:'',contentType:'',filename:''};
test('owner and bridge exchange leases, verify evidence and save one undoable note',async t=>{
  const h=await harness(t,{PM_MODULES_DIR:resolve('modules')});
  const {headers}=await enroll(h),token={Authorization:'Bearer '+createAgent(h.store,'mac',['agents.bridge'])};
  const post=(path:string,data:unknown={})=>h.call('/api/research-rag/'+path,'POST',data,headers);
  const get=(path:string)=>h.call('/api/research-rag/'+path,'GET',undefined,headers);
  const claim=async(wait=0)=>(await h.call('/api/agent-bridge/rag?wait='+wait,'GET',undefined,token)).json();
  const reply=async(j:{id:string,lease:string},output:unknown)=>{
    const res=await h.call('/api/agent-bridge/rag/'+j.id,'POST',{lease:j.lease,ok:true,output},token);
    assert.equal(res.status,200,await res.text());
  };
  const submit=async(name:string,input:unknown)=>{
    const receipt=await h.gateway.submit(owner,name,input);assert.equal(receipt.state,'succeeded');return receipt;
  };
  const {id}= (await submit('research.topic.create',{title:'主題',question:'問題'})).result as {id:string};
  await submit('literature.apply',{userId:'1',baseVersion:0,version:1,synced:1,reset:true,items:[book],collections:[],deletedItems:[],deletedCollections:[]});
  const topic=await h.gateway.read('research.detail',{id});
  await submit('research.literature.add',{id,updated:topic.updated,papers:[{key:book.key,title:book.title,creators:book.creators,year:book.year,DOI:''}]});
  const path='topic/'+id;
  assert.equal((await h.call('/api/research-rag/'+path)).status,401);
  assert.equal((await h.call('/api/research-rag/'+path,'GET',undefined,token)).status,403);
  for(let i=0;i<20;i++) assert.equal((await get(path)).status,200);
  assert.deepEqual((await (await get(path)).json()).literature,[{key:book.key,status:'pending',chunks:0}]);
  assert.equal((await post(path+'/index')).status,200);
  assert.deepEqual((await (await get(path)).json()).literature,[{key:book.key,status:'no_pdf',chunks:1}]);
  for(const term of ['信度','t檢定','Ｔ','researcher']) assert.equal(h.rag.index.search([term],null).length,1,term);
  assert.deepEqual(h.rag.index.search(['" AND OR NOT *'],null),[]);
  const create=async()=>(await (await post('jobs',{topic:id,scope:'topic',kind:'notes',engine:'claude'})).json()).id;
  const waiting=claim(3),job=await create(),exp=await waiting;
  assert.equal(exp.id,job);assert.equal(exp.stage,'expand');
  const next=claim(3);await reply(exp,{terms:['信度']});const ans=await next;
  assert.equal(ans.stage,'answer');assert.match(ans.prompt,/Researchers/);
  const output=(passage:number)=>({title:'摘要',sections:[{heading:'發現',items:[
    {text:'概述',basis:'literature',citations:[{passage,quote:'international'}]},
    {text:'推測',basis:'literature',citations:[{passage,quote:''},{passage,quote:'未出現'}]}]}]});
  await reply(ans,output(1));
  const jobPath='jobs/'+job,draft=await (await get(jobPath)).json();
  assert.equal(draft.status,'ready');const items=draft.result.sections[0].items;
  assert.equal(items[0].citations[0].verified,true);assert.equal(items[1].basis,'inference');
  assert.deepEqual(items[1].citations.map((c:{verified:boolean})=>c.verified),[false,false]);
  const saved=await Promise.all([post(jobPath+'/save'),post(jobPath+'/save')]);
  assert.ok(saved.some(r=>r.status===200));
  const receipt=await saved.find(r=>r.status===200)!.json();
  assert.equal((await h.gateway.read('research.detail',{id})).notes.length,1);
  await h.gateway.undo(receipt.id);assert.equal((await (await get(jobPath)).json()).receipt,null);assert.equal((await post(jobPath+'/save')).status,200);
  const forged=await create();await reply(await claim(),{terms:['信度']});await reply(await claim(),output(2));
  assert.equal((await (await get('jobs/'+forged)).json()).status,'failed');
  const cancelled=await create(),late=await claim();
  const active=async()=>(await h.call('/api/agent-bridge/rag/'+cancelled+'?lease='+late.lease,'GET',undefined,token)).json();
  assert.deepEqual(await active(),{active:true});await post('jobs/'+cancelled+'/cancel');
  assert.deepEqual(await active(),{active:false});await reply(late,{terms:['x']});
  assert.equal((await (await get('jobs/'+cancelled)).json()).status,'cancelled');
  const expired=await create();
  for(let i=0;i<3;i++) {const j=await claim();assert.equal(j.id,expired);h.store.db.prepare('UPDATE rag_jobs SET expires=0 WHERE id=?').run(expired);await reply(j,{terms:['x']});}
  assert.equal(await claim(),null);assert.equal((await (await get('jobs/'+expired)).json()).status,'failed');
  for(const mod of ['research','agents','literature']) {
    h.store.db.prepare('INSERT OR REPLACE INTO module_state VALUES (?,0)').run(mod);
    for(const res of [await get(path),await get(jobPath),await post(jobPath+'/save'),await h.call('/api/agent-bridge/rag','GET',undefined,token)])
      assert.equal(res.status,404);
    h.store.db.prepare('DELETE FROM module_state WHERE id=?').run(mod);
  }
});

test('index queue resumes pending work, retries failures and replaces changed or removed attachments',async t=>{
  const h=await harness(t,{PM_MODULES_DIR:resolve('modules')});
  let version=0,downloads=0;
  let bytes=Buffer.from('broken');
  h.literature.file=async()=>{downloads++;return {data:bytes,name:'a.pdf',type:'application/pdf'};};
  const attachment={...book,key:'FILE0001',itemType:'attachment',parentItem:book.key,filename:'a.pdf',contentType:'application/pdf'};
  const state=()=>h.store.db.prepare('SELECT status FROM rag_documents WHERE key=?').get(book.key)?.status;
  const status=async(s:string)=>{
    for(let i=0;i<250 && state()!==s;i++) await new Promise(r=>setTimeout(r,20));
    assert.equal(state(),s);
  };
  const sync=async(items:typeof book[])=>{
    version++;
    assert.equal((await h.gateway.submit(owner,'literature.apply',{userId:'1',baseVersion:0,version,reset:true,synced:1,
      items,collections:[],deletedItems:[],deletedCollections:[]})).state,'succeeded');
  };
  await sync([book,attachment]);await h.rag.index.refresh([]);
  assert.equal(downloads,0);await h.rag.index.refresh([book.key]);assert.equal(state(),'pending');await status('failed');
  bytes=pdf(['']);await h.rag.index.refresh([book.key],true);await status('no_text');
  bytes=pdf(['Page one','Page two']);await sync([book,{...attachment,version:version+1}]);
  await h.rag.index.refresh([book.key]);await status('ready');
  assert.deepEqual(h.rag.index.search(['Page'],null).map(p=>p.page).sort(),[1,2]);
  const first={...attachment,version};
  const read=h.literature.file;
  h.literature.file=async key=>{if(key==='FILE0002'){downloads++;throw Error();}return read(key);};
  bytes=pdf(['Extra']);
  await sync([book,first,{...attachment,key:'FILE0002',version:version+1}]);
  await h.rag.index.refresh([book.key]);await status('ready');assert.equal(downloads,4);
  assert.deepEqual(h.rag.index.search(['Page'],null).map(p=>p.page).sort(),[1,2]);
  assert.deepEqual(h.rag.index.search(['Extra'],null),[]);
  h.literature.file=read;
  await h.rag.index.refresh([book.key]);assert.equal(downloads,4);
  await h.rag.index.refresh([book.key],true);await status('ready');
  assert.equal(h.rag.index.search(['Extra'],null)[0].attachment,'FILE0002');
  await h.rag.index.refresh([]);assert.equal(downloads,5);
  h.store.db.prepare("UPDATE rag_documents SET status='pending',indexed=?").run(JSON.stringify([{key:first.key,version:first.version,status:'ready'}]));
  await h.rag.index.stop();
  const restarted=await openRuntime(h.config);
  try {
    restarted.literature.file=h.literature.file;
    assert.equal(downloads,5);
    restarted.rag.index.start();await status('ready');assert.equal(downloads,6);
    await sync([book,{...attachment,version:version+1}]);
    await restarted.rag.index.refresh([]);
    assert.equal(state(),'metadata');assert.equal(downloads,6);
    assert.deepEqual(restarted.rag.index.search(['Page'],null),[]);
    assert.equal(restarted.rag.index.search(['信度'],null).length,1);
    await sync([]);await restarted.rag.index.refresh([]);assert.deepEqual(restarted.rag.index.search(['信度','Page'],null),[]);
  } finally {await restarted.rag.index.stop();restarted.store.db.close();}
});

test('topic retrieval gives each paper two passages before filling remaining slots',async t=>{
  const h=await harness(t,{PM_MODULES_DIR:resolve('modules')});
  const keys=['BOOK0001','BOOK0002'];
  for(const key of keys) {
    const meta=JSON.stringify({key,title:'',creators:[],year:'',DOI:''});
    h.store.db.prepare("INSERT INTO rag_documents VALUES (?,'',?,'[]','ready',1,'[]')").run(key,meta);
    for(let i=0;i<45;i++) {
      const text=key===keys[0]?'method method method':'method miscellaneous';
      const {lastInsertRowid}=h.store.db.prepare('INSERT INTO rag_chunks(key,text) VALUES (?,?)').run(key,text);
      h.store.db.prepare('INSERT INTO rag_fts(rowid,tokens) VALUES (?,?)').run(lastInsertRowid,text);
    }
  }
  const missing='BOOK0003';
  h.store.db.prepare("INSERT INTO rag_documents VALUES (?,'',?,'[]','no_pdf',1,'[]')").run(missing,JSON.stringify({key:missing}));
  h.store.db.prepare('INSERT INTO rag_chunks(key,text) VALUES (?,?)').run(missing,'unmatched abstract');
  const rows=h.rag.index.search(['methods'],[...keys,missing]);
  assert.equal(rows.length,40);assert.deepEqual(rows.slice(0,5).map(r=>r.key),[keys[0],keys[1],missing,keys[0],keys[1]]);
  assert.equal(h.rag.index.search(['methods'],null).length,8);
});

test('only the RAG result accepts a 2 MiB payload and revoked bridge waiters cannot claim jobs',async t=>{
  const h=await harness(t,{PM_MODULES_DIR:resolve('modules')});
  const token={Authorization:'Bearer '+createAgent(h.store,'waiting',['agents.bridge'])};
  const large={lease:crypto.randomUUID(),ok:true,output:{data:'x'.repeat(2*1024*1024)}};
  assert.equal((await h.call('/api/agent-bridge/rag/'+crypto.randomUUID(),'POST',large,token)).status,200);
  assert.equal((await h.call('/api/agent-bridge/events','POST',large,token)).status,413);
  const waiting=h.call('/api/agent-bridge/rag?wait=1','GET',undefined,token);
  await new Promise(r=>setImmediate(r));
  h.store.db.prepare("UPDATE agents SET revoked=1 WHERE name='waiting'").run();
  assert.equal((await waiting).status,401);
});

test('migration 10 upgrades a populated version 9 database once and keeps the original checksums',()=>{
  const db=openDb(':memory:');
  try {
    db.function('pm_seal_action_result',(_id,_result)=>null);
    db.exec('CREATE TABLE core_migrations(id INTEGER PRIMARY KEY,checksum TEXT NOT NULL) STRICT');
    for(const m of migrations.slice(0,9)) {
      db.exec(m.sql);db.prepare('INSERT INTO core_migrations VALUES (?,?)').run(m.id,sha256(m.sql));
    }
    db.exec("INSERT INTO settings VALUES ('test-key','preserved')");
    assert.equal(migrate(db),true);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version,10);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='test-key'").get()?.value,'preserved');
    assert.equal(migrate(db),false);
    db.exec("INSERT INTO rag_fts(tokens) VALUES ('信度 research')");
    assert.equal(db.prepare('SELECT count(*) AS n FROM rag_fts WHERE rag_fts MATCH ?').get('信度')?.n,1);
  } finally {db.close();}
});

test('PDF word boundaries survive CJK spaces, compatibility radicals and wrapped Latin words',()=>{
  assert.deepEqual(tokens('我效\n能與 ⼯ 作'),['我效','效能','能與','與工','工作']);
  assert.deepEqual(tokens('效\u00ad 能 regres-\nsion'),['效能','regression']);
  const claim={text:'結果',basis:'literature',citations:[{passage:1,quote:'我效能與工作 regression'}]};
  const draft=verify({title:'筆記',sections:[{heading:'發現',items:[claim]}]},
    [{...book,page:1,attachment:'FILE0001',text:'我效\n能與 ⼯ 作 regres-\nsion'}]);
  assert.equal(draft.sections[0].items[0].citations[0].verified,true);
});

test('refresh serializes library snapshots, yields after 200 documents and tolerates closing between batches',async t=>{
  const h=await harness(t,{PM_MODULES_DIR:resolve('modules')});
  const runtime=await openRuntime(h.config);
  const rows=Array.from({length:401},(_,i)=>({...book,key:String(i).padStart(8,'0')}));
  const count=()=>Number(runtime.store.db.prepare('SELECT count(*) AS n FROM rag_documents').get()!.n);
  const starts:number[]=[];
  const read=runtime.gateway.read.bind(runtime.gateway);
  t.mock.method(runtime.gateway,'read',async(name:string)=>{
    if(name!=='literature.index') return read(name);
    starts.push(count());
    return rows.map(({key,version,title,creators,year,DOI,abstractNote,itemType,parentItem,contentType,filename})=>
      ({key,version,title,creators,year,DOI,abstractNote,itemType,parentItem,contentType,filename}));
  });
  try {
    const first=runtime.rag.index.refresh([]),second=runtime.rag.index.refresh([]);
    await new Promise(r=>setImmediate(r));assert.equal(count(),200);
    await Promise.all([first,second]);assert.deepEqual(starts,[0,401]);
    const last=runtime.rag.index.refresh([]);
    await new Promise(r=>setImmediate(r));runtime.store.db.close();
    await last;
  } finally {await runtime.rag.index.stop();if(runtime.store.db.isOpen) runtime.store.db.close();}
});

test('coverage preserves topic and library totals at retrieval',async t=>{
  const h=await harness(t,{PM_MODULES_DIR:resolve('modules')});
  const papers=Array.from({length:43},(_,i)=>({...book,key:String(i).padStart(8,'0')}));
  await h.gateway.submit(owner,'literature.apply',{userId:'1',baseVersion:0,version:1,reset:true,synced:1,
    items:papers,collections:[],deletedItems:[],deletedCollections:[]});
  const created=await h.gateway.submit(owner,'research.topic.create',{title:'測試',question:'方法'});
  const {id,updated}=created.result as {id:string,updated:number};
  await h.gateway.submit(owner,'research.literature.add',{id,updated,papers:papers.slice(1).map(({key,title,year,creators,DOI})=>({key,title,year,creators,DOI}))});
  for(const scope of ['topic','library'] as const) {
    const job=await h.rag.create({topic:id,scope,engine:'claude',kind:'notes',prompt:''});
    const exp=await h.rag.poll(0,new AbortController().signal,()=>{});
    await h.rag.complete(job.id,{lease:exp!.lease,ok:true,output:{terms:['信度']}});
    const {jobs}=await h.rag.overview(id,{online:false,lastSeen:null});
    assert.deepEqual(jobs.find(j=>j.id===job.id)?.coverage,{included:40,total:scope==='topic'?42:43});
    assert.deepEqual(h.rag.detail(job.id).coverage,{included:40,total:scope==='topic'?42:43});
    h.rag.cancel(job.id);
    if(scope==='library') {
      h.store.db.exec('DELETE FROM rag_documents');
      assert.deepEqual(h.rag.detail(job.id).coverage,{included:40,total:43});
    }
  }
});

test('quote verification counts normalized characters and accepts long matches',()=>{
  for(const [quote,expected] of [['12345 6789',false],['𠀀'.repeat(5),false],['12345 67890',true],['甲'.repeat(201),true]] as const) {
    const claim={text:'結果',basis:'literature',citations:[{passage:1,quote}]};
    const draft=verify({title:'筆記',sections:[{heading:'發現',items:[claim]}]},[{...book,page:1,attachment:null,text:quote}]);
    assert.equal(draft.sections[0].items[0].citations[0].verified,expected);
  }
});
