import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { owner } from '../src/core/agents.ts';
import { AppError } from '../src/core/errors.ts';
import { enroll, harness } from './fixtures/harness.ts';

test('exercise reads upstream, restores plans and uploads only after approval or grant',async t=>{
  const h=await harness(t,{PM_EXERCISE_ORIGIN:'https://exercise.example.com',PM_MODULES_DIR:resolve('modules')});
  assert.ok(h.modules.list().find(x=>x.id==='exercise')?.enabled);
  assert.equal(h.exercise.configured(),false);
  await assert.rejects(h.gateway.read('exercise.library'),{code:'auth_expired'});
  h.store.vault.set('exercise','ec_test');
  const date='2026-11-26', before={exerciseId:'squat',reminderEnabled:false,reminderTime:null};
  const after={...before,reminderEnabled:true,reminderTime:'18:00'};
  const photo=Buffer.from([255,216,255,...Buffer.from('private-jpeg')]);
  const data={id:'workout',exerciseId:'squat',durationSeconds:32,startedAt:'2026-11-26T01:00:00.000Z'};
  let current:typeof after|typeof before=before,uploads=0,fail=false,shared=false;
  h.exercise.transport.send=async spec=>{
    assert.deepEqual(spec.hosts,['exercise.example.com']);
    assert.equal(spec.headers.authorization,'Bearer ec_test');
    if(spec.method==='GET')return {items:[current]};
    if(spec.method==='PUT'){current={...before,...JSON.parse(spec.body!)};return current;}
    assert.equal(spec.jpeg,'upload');
    assert.deepEqual(Buffer.from(spec.body!,'base64'),photo);
    uploads++;
    if(fail)throw new AppError('network');
    return {id:data.id,talkStatus:shared?'sent':'pending'};
  };
  assert.deepEqual((await h.gateway.read('exercise.plan',{date})).items,[before]);
  const change=await h.gateway.submit(owner,'exercise.edit',{date,before,after});
  assert.equal(change.state,'succeeded');assert.deepEqual(current,after);
  assert.equal((await h.gateway.undo(change.id)).undoState,'succeeded');assert.deepEqual(current,before);
  const pending=await h.exercise.upload(data,photo);
  assert.equal(pending.state,'pending');assert.equal(uploads,0);
  const enable=await h.gateway.submit(owner,'system.grant.enable',h.exercise.grant);
  const now=Date.now();
  for(const receipt of [pending,enable])h.gateway.approve(receipt.id,receipt.payloadHash,now+600000);
  t.mock.method(Date,'now',()=>now+600000);
  await h.gateway.tick();
  assert.equal(h.gateway.get(owner,pending.id).state,'succeeded');
  assert.deepEqual(h.gateway.get(owner,pending.id).result,{uploaded:true,shared:false});
  shared=true;
  assert.deepEqual((await h.exercise.upload(data,photo)).result,{uploaded:true,shared:true});
  fail=true;
  const failed=await h.exercise.upload(data,photo);
  assert.notEqual(failed.state,'succeeded');assert.equal(failed.result,null);
  assert.doesNotMatch(JSON.stringify(h.store.db.prepare('SELECT * FROM audit').all()),new RegExp(photo.toString('base64')+'|private-jpeg'));
});


test('owner routes keep the token private and proxy JPEG photos',async t=>{
  const h=await harness(t,{PM_EXERCISE_ORIGIN:'https://exercise.example.com',PM_MODULES_DIR:resolve('modules')});
  const {headers}=await enroll(h);
  const path='/api/exercise/connection';
  const token='ec_'+'a'.repeat(43);
  assert.equal((await h.call(path)).status,401);
  const saved=await h.call(path,'POST',{token},headers);
  assert.deepEqual(await saved.json(),{connected:true});
  assert.equal(h.store.vault.get('exercise'),token);
  const photo=Buffer.from([255,216,255,1,128,255,217]);
  h.exercise.transport.send=async spec=>{
    assert.equal(spec.jpeg,'download');
    assert.equal(spec.url,'https://exercise.example.com/api/workouts/test/photo');
    return photo.toString('base64');
  };
  const response=await h.call('/api/exercise/photo/test','GET',undefined,headers);
  assert.equal(response.headers.get('content-type'),'image/jpeg');
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),photo);
  assert.deepEqual(await (await h.call(path,'POST',{token:null},headers)).json(),{connected:false});
  assert.equal(h.store.vault.get('exercise'),undefined);
});


test('calendar includes complete Sunday to Saturday weeks and every date',async()=>{
  const {calendarCells}=await import(new URL('../public/exercise.page.js',import.meta.url).href);
  for(const [month,days,leading,trailing] of [['2026-08',31,6,5],['2026-11',30,0,12]] as const){
    const cells=calendarCells(month);
    assert.equal(cells.length,leading+days+trailing);
    assert.equal(new Date(cells[0]).getUTCDay(),0);
    assert.deepEqual(cells.slice(leading,leading+days),Array.from({length:days},(_,i)=>month+'-'+String(i+1).padStart(2,'0')));
    assert.ok(cells.slice(1).every((date:string,i:number)=>Date.parse(date)-Date.parse(cells[i])===86400000));
  }
});

test('home and exercise request the Taipei day plan', async () => {
  const {readTodayPlan}=await import(new URL('../public/exercise.page.js',import.meta.url).href);
  const {taipeiDay}=await import(new URL('../public/audit.js',import.meta.url).href);
  const date=taipeiDay.format(new Date());
  assert.equal(await readTodayPlan((path:string)=>path),'/api/read/exercise.plan?date='+date);
});

test('exercise requires an HTTPS origin before accepting credentials, grants or uploads', async t => {
  const h=await harness(t,{PM_MODULES_DIR:resolve('modules')});
  const {headers}=await enroll(h);
  assert.deepEqual(await (await h.call('/api/exercise/connection','GET',undefined,headers)).json(),
    {connected:false,configured:false,grant:null,enabled:false});
  await assert.rejects(h.gateway.read('exercise.library'),{code:'action_disabled'});
  await assert.rejects(h.exercise.upload({id:'attempt',exerciseId:'walk',startedAt:new Date().toISOString(),durationSeconds:1},Buffer.alloc(0)),{code:'action_disabled'});
  const grant={id:'exercise-upload',actor:'module:exercise',actions:['exercise.upload'],purpose:'上傳打卡',destination:'invalid.example'};
  await assert.rejects(h.gateway.submit(owner,'system.grant.enable',grant),{code:'invalid_input'});
});
