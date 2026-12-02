import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { cpSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { check } from '../fixtures/property.ts';
import { enroll, loadStepUp, harness, workspace } from '../fixtures/harness.ts';
import { owner } from '../../src/core/agents.ts';
import { openDb, sha256 } from '../../src/db/index.ts';
import { openStore } from '../../src/core/store.ts';
import { migrateModule } from '../../src/db/module-db.ts';
import { Scheduler } from '../../src/core/scheduler.ts';
import { deposit } from '../fixtures/deposits.ts';
import { makePreview } from '../../src/finance/import.ts';
import { readStatement } from '../../src/finance/workbook.ts';
import { parseDeposits } from '../../src/finance/statements.ts';

async function moduleHarness(t:TestContext,...names:string[]) {
  const {root}=workspace(t);
  const dir=join(root,'modules');
  for (const name of names) {
    const target=join(dir,name), source=resolve('modules',name);
    mkdirSync(target,{recursive:true});
    for (const file of ['migrations','module.json']) cpSync(join(source,file),join(target,file),{recursive:true});
    writeFileSync(join(target,'index.ts'),'export * from '+JSON.stringify(pathToFileURL(join(source,'index.ts')).href));
  }
  return harness(t,{PM_MODULES_DIR:dir});
}

test('passkey polling leaves the audit tip unchanged', async t=>{
  const h=await harness(t), {headers,device}=await enroll(h);
  const audit=()=>h.store.db.prepare('SELECT seq,mac,(SELECT count(*) FROM audit) AS n FROM audit_head').get();
  const before=audit();
  await loadStepUp(h,device,headers);
  assert.equal((await h.call('/api/auth/device-token','POST',{},headers)).status,200);
  const tip=audit();
  assert.notDeepEqual(tip,before);
  await check({runs:3,generate:r=>r.int(2,3)},async polls=>{
    for(let i=0;i<polls;i++) assert.equal((await h.call('/api/auth/passkeys','GET',undefined,headers)).status,200);
    assert.deepEqual(audit(),tip);
  });
});

test('idle ticks coexist with a reserved writer', async t=>{
  const h=await harness(t), writer=openDb(h.store.path);
  h.store.db.exec('PRAGMA busy_timeout=0');
  try {
    writer.exec('BEGIN IMMEDIATE');
    await check({runs:4,generate:r=>r.int(1,5)},async repeats=>{
      for(let i=0;i<repeats;i++) await h.gateway.tick();
    });
  } finally {writer.close();}
});

test('cancellation follows the logical deadline', async t=>{
  const h=await harness(t,{PM_APPROVAL_DELAY_MS:'1000'});
  let now=Date.UTC(2031,1,1);
  t.mock.method(Date,'now',()=>now);
  h.gateway.register('demo.high',{risk:'high',schema:z.null(),describe:()=>'測試',run:()=>({})},'high');
  await check({runs:4,generate:r=>r.int(1,999)},async margin=>{
    for(const offset of [-margin,0,margin]) {
      const a=await h.gateway.submit(owner,'demo.high',null);
      h.gateway.approve(a.id,a.payloadHash,now+5000);
      now+=1000+offset;
      const cancel=()=>h.gateway.decide(a.id,'cancel');
      if(offset<0) assert.equal(cancel().state,'cancelled');
      else assert.throws(cancel,{code:'action_conflict'});
    }
  });
});

test('midnight grace retains the preceding occurrence day', async t=>{
  const h=await harness(t);
  t.mock.method(h.modules,'enabled',()=>true);
  const calls=t.mock.method(h.gateway,'submit',async()=>({}));
  const scheduler=new Scheduler(h.modules,h.gateway);
  await check({runs:8,generate:r=>({day:r.int(0,366),late:r.int(1,30)})},async ({day,late})=>{
    const at=Date.UTC(2028,0,1+day,15,59);
    const date=new Date(at).toISOString().slice(0,10);
    h.modules.schedules.set('sample',[{action:'sample.daily',at:'23:59',zone:'Asia/Taipei',maxLateMinutes:late}]);
    calls.mock.resetCalls();
    for(const offset of [0,late,late+1]) await scheduler.tick(new Date(at+offset*60000));
    assert.deepEqual(calls.mock.calls.map(c=>c.arguments.slice(2)),Array(2).fill([{day:date},'schedule/sample.daily/'+date]));
  });
});

test('stale quick undo preserves the later edit', async t=>{
  const {gateway}=await moduleHarness(t,'quick','finance');
  await check({runs:5,generate:r=>r.int(1,500)},async amount=>{
    const add=await gateway.submit(owner,'quick.add',{text:'午餐 '+amount});
    const {id,day}=add.result as {id:string;day:string};
    const edit=(n:number)=>gateway.submit(owner,'quick.edit-expense',{id,day,label:'午餐',amount:String(n)});
    const first=await edit(amount+1);
    assert.equal((await edit(amount+2)).state,'succeeded');
    const before=await gateway.read('quick.today');
    for(const action of [first,add]) {
      assert.equal((await gateway.undo(action.id)).error,'action_conflict');
      assert.deepEqual(await gateway.read('quick.today'),before);
    }
  });
});

test('imported withdrawals and deposits preserve cash spending totals', async t=>{
  await check({runs:3,generate:r=>({cash:r.int(10,5000),cost:r.int(1,100)})},async ({cash,cost})=>{
    const h=await moduleHarness(t,'quick','finance'), actor={...owner,useBank:()=>true};
    const bytes=deposit('fubon',[
      ['2026/03/03','2026/03/03 08:45:00','提款',cash,null,5000,''],
      ['2026/03/04','2026/03/04 08:45:00','ＡＴＭ存款',null,cash,5000+cash,'']]);
    const preview=makePreview(h.store.db,sha256(bytes),parseDeposits(readStatement(bytes)));
    const rows=preview.accounts[0].rows.map(({ref,kind})=>({ref,kind}));
    assert.equal((await h.gateway.submit(actor,'finance.import',{rows,token:preview.token})).state,'succeeded');
    assert.equal((await h.gateway.submit(owner,'quick.add-expense',{day:'2026-03-05',label:'午餐',amount:String(cost)})).state,'succeeded');
    const month=await h.gateway.read('finance.month',{month:'2026-03'},actor);
    assert.deepEqual([month.total,month.income],[String(cost),'0']);
  });
});

test('incremental library rejects older rows atomically', async t=>{
  const {gateway}=await moduleHarness(t,'literature');
  await check({runs:5,generate:r=>r.int(2,999)},async version=>{
    const item={key:'BOOK0001',version,title:'書',creators:[],year:'',DOI:'',date:'',tags:[],collections:[],dateModified:'',
      publicationTitle:'',url:'',abstractNote:'',itemType:'book',parentItem:'',linkMode:'',contentType:'',filename:''};
    const base={userId:'1',baseVersion:0,version,synced:1,reset:true,items:[item],
      collections:[{key:'COLL0001',version,name:'原文'}],deletedItems:[],deletedCollections:[]};
    assert.equal((await gateway.submit(owner,'literature.apply',base)).state,'succeeded');
    const meta=await gateway.read('literature.meta');
    const list=await gateway.read('literature.collections');
    for(const field of ['items','collections'] as const) {
      const patch={...base,reset:false,baseVersion:version,version:version+2,
        [field]:base[field].map(row=>({...row,version:version-1})),deletedCollections:['COLL0001']};
      assert.equal((await gateway.submit(owner,'literature.apply',patch)).error,'action_conflict');
      assert.deepEqual(await gateway.read('literature.meta'),meta);
      assert.deepEqual(await gateway.read('literature.collections'),list);
    }
  });
});

test('Zotero deletion advances the snapshot and mixed revisions leave it intact',async t=>{
  await check({runs:3,generate:r=>r.int(2,999)},async version=>{
    const {literature,gateway}=await moduleHarness(t,'literature');
    literature.configure({zotero:{userId:'1',apiKey:'A'.repeat(24)}});
    let revision=version,mixed=false;
    literature.transport.send=async spec=>{
      const path=new URL(spec.url).pathname;
      const data=path.endsWith('/deleted')?{collections:['COLL0001'],items:[]}:
        path.endsWith('/collections') && revision===version?[{key:'COLL0001',version:1,data:{name:'原文'}}]:[];
      return {status:200,version:revision+Number(mixed && path.endsWith('/items')),wait:0,data};
    };
    await literature.sync();
    assert.equal((await gateway.read('literature.collections')).collections.length,1);
    revision++;
    await literature.sync();
    const meta=await gateway.read('literature.meta');
    assert.equal(meta.library_version,revision);
    assert.equal((await gateway.read('literature.collections')).collections.length,0);
    mixed=true;
    await assert.rejects(literature.sync(),{code:'action_conflict'});
    assert.deepEqual(await gateway.read('literature.meta'),meta);
  });
});

test('legacy upgrade changes only unpaired imported cash movements',t=>check({
  runs:4,generate:r=>({amount:r.int(1,99999),label:r.pick(['跨提','提款','領現'])})
},({amount,label})=>{
  const store=openStore(workspace(t).config);
  const migration=(name:string)=>({name,source:readFileSync('modules/finance/migrations/'+name,'utf8')});
  const first=migration('0001_init.sql');
  try {
    migrateModule(store.path,'finance',[first]);
    store.db.exec("INSERT INTO m_finance_accounts VALUES ('bank','fubon','1234','銀行',0); INSERT INTO m_finance_imports VALUES ('batch','bank','sha','2026-03-01','2026-03-31',4,0)");
    const insert=store.db.prepare(`INSERT INTO m_finance_transactions
      (id,account_id,import_id,day,direction,amount_milli,label,note,kind,fingerprint,transfer_id,pairable,created_at)
      VALUES (?,?,?,'2026-03-01',?,?,?,'',?,?,?,1,0)`);
    insert.run('1','bank','batch','out',amount,label,'expense','1',null);
    insert.run('2','bank','batch','in',amount,'ＡＴＭ存款','income','2',null);
    insert.run('3','bank','batch','out',amount,label,'transfer','3','pair');
    insert.run('4','cash',null,'out',amount,label,'expense','4',null);
    insert.run('5','bank','batch','out',amount,'午餐','expense','5',null);
    migrateModule(store.path,'finance',[first,migration('0002_cash_transfers.sql')]);
    const rows=store.db.prepare('SELECT kind,pairable,amount_milli FROM m_finance_transactions ORDER BY id').all();
    assert.deepEqual(rows.map(Object.values),[['transfer',0,amount],['transfer',0,amount],['transfer',1,amount],['expense',1,amount],['expense',1,amount]]);
  } finally {store.db.close();}
}));
