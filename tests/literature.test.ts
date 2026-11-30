import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { migrateModule } from '../src/db/module-db.ts';
import { owner } from '../src/core/agents.ts';
import { resolve } from 'node:path';
import { crc32,deflateRawSync } from 'node:zlib';
import { literatureClient } from '../modules/literature/client.ts';
import { library } from '../modules/literature/index.ts';
import { extractFile } from '../modules/literature/zip.ts';
import { AppError } from '../src/core/errors.ts';
import { requestTimeoutMs, validatedAddress, type RequestSpec } from '../src/connectors/network.ts';
import { harness,enroll } from './fixtures/harness.ts';

test('only binary downloads get the longer connector timeout and test overrides take priority', () => {
  const spec: RequestSpec = { url:'https://webdav.pcloud.com', hosts:['webdav.pcloud.com'], method:'GET', headers:{}, errors:{} };
  assert.equal(requestTimeoutMs(spec), 15_000);
  assert.equal(requestTimeoutMs({...spec, jpeg:'download'}), 15_000);
  assert.equal(requestTimeoutMs({...spec, binary:'download'}), 120_000);
  assert.equal(requestTimeoutMs({...spec, binary:'download', test:{loopback:true, ca:'', timeoutMs:250}}), 250);
});

function archive(filename:string,method:number) {
  const name=Buffer.from(filename),plain=Buffer.from('PDF 測試'),packed=method===8?deflateRawSync(plain):plain;
  const local=Buffer.alloc(30),central=Buffer.alloc(46),end=Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50); local.writeUInt16LE(method,8);
  local.writeUInt32LE(crc32(plain),14); local.writeUInt32LE(packed.length,18); local.writeUInt32LE(plain.length,22);
  local.writeUInt16LE(name.length,26);
  central.writeUInt32LE(0x02014b50); local.copy(central,10,8,28);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1,8); end.writeUInt16LE(1,10);
  end.writeUInt32LE(central.length+name.length,12); end.writeUInt32LE(local.length+name.length+packed.length,16);
  return Buffer.concat([local,name,packed,central,name,end]);
}
test('literature ZIP reads stored and deflated files and rejects traversal, encryption and damaged sizes',()=>{
  for(const method of [0,8]) assert.equal(extractFile(archive('全文.pdf',method),'').data.toString(),'PDF 測試');
  assert.throws(()=>extractFile(archive('../x',0),''),{code:'invalid_response'});
  const encrypted=archive('x',0); encrypted.writeUInt16LE(1,6);
  assert.throws(()=>extractFile(encrypted,''),{code:'invalid_response'});
  const mismatch=archive('x',8); mismatch.writeUInt32LE(9000,22);
  assert.throws(()=>extractFile(mismatch,''),{code:'invalid_response'});
});

test('owner connects, syncs paginated Zotero metadata and reads only known WebDAV attachments',async t=>{
  const h=await harness(t,{PM_MODULES_DIR:resolve('modules')});
  const {headers}=await enroll(h);
  const auto={checked:null,error:null,paused:false};
  const path='/api/literature/connection';
  const zotero={userId:'123',apiKey:'Z'.repeat(24)},webdav={username:'reader',password:'private',url:'https://ewebdav.pcloud.com/papers'};
  const post=(body:unknown)=>h.call(path,'POST',body,headers);
  assert.equal((await h.call(path)).status,401);
  for(const url of ['https://bad.example','https://webdav.pcloud.com.evil','https://me@webdav.pcloud.com','https://webdav.pcloud.com/%2e%2e','https://webdav.pcloud.com?a']) {
    assert.equal((await post({webdav:{...webdav,url}})).status,400);
  }
  assert.equal((await post({zotero:{...zotero,apiKey:'bad'}})).status,400);
  assert.deepEqual(await (await post({zotero})).json(),{auto,enabled:true,zotero:true,webdav:false});
  const configured={auto,enabled:true,zotero:true,webdav:true};
  assert.deepEqual(await (await post({webdav})).json(),configured);
  assert.deepEqual(await (await h.call(path,'GET',undefined,headers)).json(),configured);
  const starts:number[]=[];
  const data=(spec:RequestSpec)=>{
    assert.deepEqual(spec.hosts,['api.zotero.org']);
    assert.equal(spec.headers['Zotero-API-Key'],zotero.apiKey);
    const url=new URL(spec.url);
    if(url.pathname.endsWith('/collections')) return [{key:'COLLECT1',version:1,data:{name:'閱讀'}}];
    const start=Number(url.searchParams.get('start')); starts.push(start);
    if(start) return [{key:'FILE0001',version:2,data:{itemType:'attachment',parentItem:'00000000',filename:'全文.pdf',contentType:'application/pdf'}}];
    return Array.from({length:100},(_,i)=>({key:String(i).padStart(8,'0'),version:1,data:{itemType:i===0?'book':'note',title:'書',date:'June 2024',
      creators:[{firstName:'Jo',lastName:'Wu'}],tags:[{tag:'biology'}],collections:['COLLECT1']}}));
  };
  h.literature.transport.send=async spec=>({status:200,version:2,wait:0,data:data(spec)});
  const sync=await h.call('/api/literature/sync','POST',{},headers);
  assert.equal(sync.status,200,await sync.clone().text());
  const counts=await sync.json(); assert.equal(counts.items,1); assert.equal(counts.attachments,1); assert.deepEqual(starts,[0,100]);
  for(const q of ['biology','jo wu','書']) {
    const [item]=await h.gateway.read('literature.list',{q,collection:'COLLECT1'});
    assert.equal(item.year,'2024'); assert.equal(item.key,'00000000');
  }
  assert.deepEqual(await h.gateway.read('literature.list',{collection:'MISSING1'}),[]);
  const detail=await h.gateway.read('literature.detail',{key:'00000000'});
  assert.equal(detail.attachments[0].filename,'全文.pdf'); assert.deepEqual(detail.collections,['閱讀']);
  h.literature.transport.send=async()=>{ throw new AppError('permission_missing'); };
  const failed=await h.call('/api/literature/sync','POST',{},headers);
  assert.equal((await failed.json()).code,'permission_missing');
  assert.equal((await h.gateway.read('literature.collections')).synced,counts.synced);
  let requested=0;
  h.literature.transport.send=async spec=>{
    requested++;
    assert.equal(spec.binary,'download'); assert.deepEqual(spec.hosts,['ewebdav.pcloud.com']);
    assert.equal(spec.url,webdav.url+'/zotero/FILE0001.zip');
    assert.equal(spec.headers.authorization,'Basic '+Buffer.from('reader:private').toString('base64'));
    await assert.rejects(validatedAddress(new URL('https://webdav.pcloud.com'),spec,async()=>[]),{code:'blocked_host'});
    if(requested===1) throw new AppError(spec.errors['404']);
    return archive('全文.pdf',8).toString('base64');
  };
  const file=(key:string)=>h.call('/api/literature/file/'+key,'GET',undefined,headers);
  assert.equal((await file('00000000')).status,404); assert.equal(requested,0);
  const missing=await file('FILE0001'); assert.equal(missing.status,404); assert.match((await missing.json()).what,/pCloud/);
  const pdf=await file('FILE0001'); assert.equal(pdf.status,200); assert.equal(pdf.headers.get('content-type'),'application/pdf');
  assert.match(pdf.headers.get('content-disposition')!,/filename\*=UTF-8''%/); assert.equal(await pdf.text(),'PDF 測試');
  const paused=h.literature.status().auto;
  assert.equal(paused.paused,true);
  assert.deepEqual(await (await post({webdav:null})).json(),{auto:paused,enabled:true,zotero:true,webdav:false});
});

test('incremental Zotero sync submits changed rows, restores deletions on undo and resets on account change',async t=>{
  const h=await harness(t,{PM_MODULES_DIR:resolve('modules')});
  const submit=t.mock.method(h.gateway,'submit');
  const configure=(userId:string)=>h.literature.configure({zotero:{userId,apiKey:'Z'.repeat(24)}});
  const book=(key:string,version:number,title:string,itemType='book')=>({key,version,data:{title,itemType}});
  configure('123');
  const requests:string[]=[];
  let stage=0;
  const data=(spec:RequestSpec)=>{
    const url=new URL(spec.url);
    const resource=url.pathname.split('/').pop()!;
    requests.push(resource);
    assert.equal(url.searchParams.get('since'),[null,'6','9',null][stage]);
    assert.ok(url.pathname.startsWith('/users/'+(stage===3?'456':'123')+'/'));
    if(resource==='deleted') return {items:stage===1?['DELETE01']:[],collections:stage===1?['COLLECT1']:[]};
    assert.equal(url.searchParams.get('start'),'0');
    if(resource==='collections') return stage===0?[{key:'COLLECT1',version:6,data:{name:'分類'}}]:[];
    if(stage===0) return ['UPDATE01','DELETE01','TONOTE01','STABLE01'].map(key=>book(key,1,key));
    if(stage===1) return [book('UPDATE01',7,'修訂'),book('NEWKEY01',8,'新書'),book('TONOTE01',9,'筆記','note')];
    return stage===3?[book('SECOND01',1,'新帳號')]:[];
  };
  h.literature.transport.send=async spec=>({status:200,version:[6,9,9,1][stage],wait:0,data:data(spec)});
  const list=()=>h.gateway.read('literature.list');
  await h.literature.sync();
  const initial=await list(), initialMeta=await h.gateway.read('literature.meta');
  assert.deepEqual(requests.splice(0),['collections','items']);
  const first=(await submit.mock.calls.at(-1)!.result!)!;
  stage=1;
  const delta=await h.literature.sync() as {changed:number;deleted:number;items:number};
  assert.deepEqual(requests.splice(0),['collections','items','deleted']);
  assert.deepEqual([delta.changed,delta.deleted,delta.items],[2,3,3]);
  const call=submit.mock.calls.at(-1)!;
  const payload=library.parse(call.arguments[2]);
  assert.deepEqual(payload.items.map((i:{key:string})=>i.key),['UPDATE01','NEWKEY01']);
  assert.deepEqual(payload.deletedItems,['DELETE01','TONOTE01']);
  assert.deepEqual(payload.collections,[]);
  assert.equal(payload.reset,false);
  assert.equal(payload.version,9);
  const after=await list();
  assert.equal((await h.gateway.undo(first.id)).error,'action_conflict');
  const stale=await h.gateway.submit(owner,'literature.apply',payload);
  assert.equal(stale.error,'action_conflict');
  stage=2;
  const noop=await h.literature.sync() as {changed:number;deleted:number};
  assert.deepEqual([noop.changed,noop.deleted],[0,0]);
  assert.deepEqual(requests.splice(0),['collections','items','deleted']);
  const undoLast=async()=>h.gateway.undo((await submit.mock.calls.at(-1)!.result!).id);
  assert.equal((await undoLast()).undoState,'succeeded');
  stage=3;
  configure('456');
  await h.literature.sync();
  assert.deepEqual(requests,['collections','items']);
  assert.equal(library.parse(submit.mock.calls.at(-1)!.arguments[2]).reset,true);
  assert.deepEqual((await list()).map((i:{key:string})=>i.key),['SECOND01']);
  assert.equal((await undoLast()).undoState,'succeeded');
  assert.deepEqual(await list(),after);
  assert.equal((await h.gateway.undo((await call.result!).id)).undoState,'succeeded');
  assert.deepEqual((await list()).sort((a:{key:string},b:{key:string})=>a.key.localeCompare(b.key)),
    initial.sort((a:{key:string},b:{key:string})=>a.key.localeCompare(b.key)));
  assert.deepEqual(await h.gateway.read('literature.meta'),initialMeta);
  assert.deepEqual((await h.gateway.read('literature.collections')).collections,[{key:'COLLECT1',name:'分類'}]);
});

test('literature migration keeps legacy rows and leaves account unknown for the next full sync',async t=>{
  const {store}=await harness(t);
  const migrations=['0001_init.sql','0002_incremental.sql'].map(name=>({name,
    source:readFileSync(new URL('../modules/literature/migrations/'+name,import.meta.url),'utf8')}));
  migrateModule(store.path,'literature',migrations.slice(0,1));
  const items=[{key:'BOOK0001',version:3,title:'研究'},{key:'BOOK0002',version:4,title:'歷史'}];
  store.db.prepare('INSERT INTO m_literature_library VALUES (1,?,?)').run('old',JSON.stringify({items,collections:[{key:'COLLECT1',name:'閱讀'}],synced:42}));
  migrateModule(store.path,'literature',migrations);
  assert.deepEqual(store.db.prepare('SELECT content FROM m_literature_items ORDER BY key').all().map(r=>JSON.parse(String(r.content))),items);
  assert.deepEqual({...store.db.prepare('SELECT * FROM m_literature_collections').get()},{key:'COLLECT1',version:0,name:'閱讀'});
  assert.deepEqual({...store.db.prepare('SELECT user_id,library_version,synced FROM m_literature_meta').get()},{user_id:null,library_version:0,synced:42});
});

const account={userId:'123',apiKey:'Z'.repeat(24)};
const response=(version:number|null,data:unknown=[],status=200,wait=0)=>({status,version,data,wait});

test('automatic changes, conditional no-ops, undo and page check cooldown',async t=>{
  const h=await harness(t,{PM_MODULES_DIR:resolve('modules')});
  let now=1;
  const client=literatureClient(h.gateway,h.store.vault,()=>true,()=>now);
  Object.assign(h.literature,client);
  const {headers}=await enroll(h);
  const post=(auth?:typeof headers)=>h.call('/api/literature/check','POST',{},auth);
  assert.equal((await post()).status,401);
  client.configure({zotero:account});
  const requests:RequestSpec[]=[];
  let version=2, deleted='UNKNOWN1';
  client.transport.send=async spec=>{
    requests.push(spec);
    const url=new URL(spec.url);
    if(spec.headers['If-Modified-Since-Version']===String(version)) return response(null,null,304);
    if(url.pathname.endsWith('/deleted')) return response(version,{items:[deleted],collections:[]});
    return response(version,version===2 && url.pathname.endsWith('/items')?[{key:'BOOK0001',version:1,data:{itemType:'book'}}]:[]);
  };
  const actions=()=>h.store.db.prepare("SELECT id,summary FROM actions WHERE name='literature.apply' ORDER BY rowid").all();
  const check=async()=>{assert.equal((await post(headers)).status,200); return client.sync();};
  await check();
  assert.equal(actions()[0].summary,'自動同步 Zotero 文獻庫');
  assert.equal(requests.length,2);
  assert.equal(requests[0].headers['If-Modified-Since-Version'],undefined);
  now+=300_000; await post(headers); assert.equal(requests.length,2);
  now++; const totals=await check();
  assert.deepEqual(totals,{items:1,collections:0,attachments:0,synced:1,changed:0,deleted:0});
  assert.equal(requests.length,3); assert.equal(actions().length,1);
  version=3; now+=300_001; await check();
  assert.equal(actions().length,1); assert.equal(requests.length,6);
  now+=300_001; await check();
  assert.equal(requests.length,7); assert.equal(requests.at(-1)!.headers['If-Modified-Since-Version'],'3');
  assert.equal(new URL(requests.at(-1)!.url).searchParams.get('since'),'2');
  deleted='BOOK0001'; version=4; now+=300_001; await check();
  assert.equal(actions().length,2); assert.equal((await h.gateway.read('literature.meta')).library_version,4);
  version=5; now+=300_001; await check();
  assert.equal(actions().length,2);
  assert.equal((await h.gateway.undo(String(actions()[1].id))).undoState,'succeeded');
  now+=300_001; await check();
  assert.equal(requests.at(-3)!.headers['If-Modified-Since-Version'],'2');
  client.transport.send=async()=>response(version,null,304);
  assert.deepEqual(await client.sync(),{items:0,collections:0,attachments:0,changed:0,deleted:0,synced:now});
  client.transport.send=async()=>response(version+1,null,304);
  await assert.rejects(client.sync(),{code:'invalid_response'});
});

test('changing page versions restart from zero once and leave the database untouched',async t=>{
  const h=await harness(t,{PM_MODULES_DIR:resolve('modules')});
  h.literature.configure({zotero:account});
  const starts:string[]=[];
  h.literature.transport.send=async spec=>{
    const start=new URL(spec.url).searchParams.get('start')!;
    starts.push(start);
    return start==='0'?response(1,Array.from({length:100},(_,i)=>({key:String(i).padStart(8,'0'),version:1,data:{name:'分類'}}))):response(2);
  };
  await assert.rejects(h.literature.sync(),{code:'action_conflict'});
  assert.deepEqual(starts,['0','100','0','100']);
  assert.equal(await h.gateway.read('literature.meta'),null);
  h.literature.transport.send=async()=>response(null);
  await assert.rejects(h.literature.sync(),{code:'invalid_response'});
});

test('manual sync joins, configuration replaces an in-flight run, disabling and stopping prevent writes',async t=>{
  const h=await harness(t,{PM_MODULES_DIR:resolve('modules')});
  let enabled=true;
  const client=literatureClient(h.gateway,h.store.vault,()=>enabled);
  client.configure({zotero:account});
  for(const operation of ['configure','disable','stop']) {
    const entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
    let calls=0;
    client.transport.send=async()=>{calls++;entered.resolve();await release.promise;return response(1);};
    const job=client.sync();
    assert.equal(client.sync(),job);
    await entered.promise;
    for(const save of [{},{webdav:null}]) {client.configure(save); assert.equal(client.sync(),job); }
    let stopped;
    if(operation==='configure') {
      client.configure({zotero:{...account,userId:'124'}});
      client.transport.send=async()=>response(1);
      const replacement=client.sync();
      assert.notEqual(job,replacement);
      await replacement;
    } else if(operation==='disable') enabled=false;
    else stopped=client.stop();
    release.resolve();
    await assert.rejects(job,{code:operation==='disable'?'action_disabled':'action_conflict'});
    await stopped;
    enabled=true;
    assert.equal(calls,1);
  }
  assert.equal(h.store.db.prepare("SELECT count(*) AS n FROM actions WHERE name='literature.apply'").get()!.n,1);
  await assert.rejects(client.sync(),{code:'action_disabled'});
});

test('automatic scheduling honors retry delay, successful backoff, auth pause and manual recovery',async t=>{
  const h=await harness(t,{PM_MODULES_DIR:resolve('modules')});
  let now=0, status=503, wait=0, calls=0;
  const client=literatureClient(h.gateway,h.store.vault,()=>true,()=>now);
  client.configure({zotero:account});
  client.transport.send=async()=>{calls++;return response(status===200?1:null,[],status,wait);};
  const tick=async(page=false)=>{client.check(page);await new Promise(r=>setImmediate(r));};
  await tick(); assert.equal(client.status().auto.error,'network');
  now=59_999; await tick(); assert.equal(calls,1);
  now=72_001; status=429; wait=400; await tick(); assert.equal(calls,2);
  now+=399_999; await tick(true); assert.equal(calls,2);
  now++; status=403; await tick(true); assert.equal(client.status().auto.paused,true);
  for(const save of [{},{webdav:null}]) assert.equal(client.configure(save).auto.paused,true);
  now+=2_000_000; await tick(); assert.equal(calls,3);
  status=200; wait=2000; await client.sync();
  assert.deepEqual(client.status().auto,{checked:now,error:null,paused:false});
  now+=1_900_000; await tick(); await tick(true); assert.equal(calls,5);
  now+=100_000; status=401; await tick(); assert.equal(client.status().auto.error,'auth_expired');
  client.configure({zotero:{...account,apiKey:'K'.repeat(24)}}); assert.equal(client.status().auto.paused,false);
  now+=1_999_999; await tick(true); await tick(); assert.equal(calls,6);
  now++; await tick(); assert.equal(calls,7);
  client.configure({zotero:{...account,userId:'456'}}); await tick(); assert.equal(calls,8);
});
