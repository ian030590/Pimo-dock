import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import '../modules/food/index.ts';
import { owner } from '../src/core/agents.ts';
import { harness } from './fixtures/harness.ts';

test('food portions, templates, conflicts, export and undo through the gateway', async t => {
  const { gateway } = await harness(t,{ PM_MODULES_DIR:fileURLToPath(new URL('../modules/',import.meta.url)) });
  const submit = (name:string,input:unknown) => gateway.submit(owner,'food.' + name,input);
  const write = async (name:string,input:unknown) => {
    const r = await submit(name,input);
    assert.equal(r.state,'succeeded',r.error ?? name);
    return r;
  };
  const undo = async (id:string) => assert.equal((await gateway.undo(id)).undoState,'succeeded');
  const date = '2026-11-26', meta = { date,slot:'午餐',note:'便當' };
  const day = () => gateway.read('food.day',{ date });
  const meal = async () => (await day()).meals[0];
  const current = async () => { const {id,updated} = await meal(); return {id,updated}; };
  const food = { name:'白飯',servingGrams:60,kcal10:751,proteinMg:1950,fatMg:90,carbsMg:16001,estimated:true };
  const created = await write('create',food);
  const [ref] = await gateway.read('food.search',{ q:'白' });
  const free = { ...food,name:'青菜',grams:45 };
  const logged = await write('meal.create',{ ...meta,items:[{ foodId:ref.id,grams:30 },free] });
  const initial = await meal();
  assert.equal(initial.items[0].kcal10,376);
  assert.equal(initial.items[0].carbsMg,8001);
  assert.equal(initial.totals.kcal10,939);
  assert.deepEqual((await day()).totals,initial.totals);
  const edited = await write('edit',{ ...food,id:ref.id,updated:ref.updated,kcal10:800 });
  const removed = await write('delete',{ id:ref.id });
  assert.deepEqual(await gateway.read('food.search'),[]);
  assert.deepEqual(await meal(),initial);
  const saved = await write('template.save',{ ...await current(),name:'雞腿便當' });
  const [template] = await gateway.read('food.templates');
  const fromTemplate = await write('meal.create',{ date:'2026-11-27',slot:'晚餐',templateId:template.id });
  const next = await gateway.read('food.day',{ date:'2026-11-27' });
  assert.deepEqual(next.totals,initial.totals);
  assert.notEqual(next.meals[0].items[0].id,initial.items[0].id);
  await undo(fromTemplate.id);
  const copy = await write('template.add',{ ...await current(),templateId:template.id });
  const copied = await meal();
  assert.equal(copied.items.length,4);
  assert.equal(new Set(copied.items.map((i:{id:string}) => i.id)).size,4);
  assert.equal(copied.totals.kcal10,1878);
  assert.equal((await submit('meal.delete',{ id:initial.id,updated:initial.updated })).error,'action_conflict');
  await undo(copy.id);
  const added = await write('item.add',{ ...await current(),item:free });
  const edit = await write('item.edit',{ ...await current(),itemId:initial.items[0].id,item:{ grams:60 } });
  assert.equal((await meal()).items[0].kcal10,751);
  const del = await write('item.delete',{ ...await current(),itemId:initial.items[0].id });
  await undo(del.id); await undo(edit.id); await undo(added.id);
  assert.deepEqual(await meal(),initial);
  const moved = await write('meal.edit',{ ...await current(),...meta,date:'2026-11-25',time:'12:00' });
  const week = await gateway.read('food.week',{ date });
  assert.equal(week.length,7);
  assert.equal(week[5].totals.kcal10,939);
  assert.equal(week[6].totals.kcal10,0);
  await undo(moved.id);
  const goal = await write('target',{ kcal10:20000,updated:0 });
  assert.equal((await day()).target.kcal10,20000);
  assert.equal((await submit('target',{ kcal10:null,updated:0 })).error,'action_conflict');
  await undo(goal.id);
  await undo(removed.id); await undo(edited.id);
  const { csv } = await gateway.read('food.export');
  for (const text of ['雞腿便當','白飯','青菜','每日目標','8001','manual']) assert.ok(csv.includes(text));
  const forgotten = await write('template.delete',{ id:template.id,updated:template.updated });
  await undo(forgotten.id); await undo(saved.id);
  const discarded = await write('meal.delete',await current());
  assert.equal((await day()).meals.length,0);
  await undo(discarded.id); assert.deepEqual(await meal(),initial);
  await undo(logged.id); await undo(created.id);
  for (const [name,input] of [
    ['create',{ ...food,source:'off' }],['create',{ ...food,kcal10:0.1 }],['create',{ ...food,servingGrams:0 }],
    ['meal.create',{ ...meta,date:'2026-02-30' }],['meal.create',{ ...meta,time:'25:00' }],
    ['meal.create',{ ...meta,items:[{ ...free,foodId:ref.id }] }],['meal.create',{ ...meta,items:[{ ...free,grams:0 }] }]
  ] as const) await assert.rejects(submit(name,input),{ code:'invalid_input' });
  await assert.rejects(gateway.read('food.day',{ date,extra:true }),{ code:'invalid_input' });
});

import {dailyAverage,scoreMeal} from '../modules/food/score.ts';
import {cachedProduct,foodGrant,lookup,recognize} from '../modules/food/services.ts';
import {enroll} from './fixtures/harness.ts';

const groups={vegetables:1,fruit:0.5,wholeGrains:1,protein:1,dairy:0.5,refinedGrains:0,
  addedSugar:false,saltyProcessed:false,friedOrHighSatFat:false};
const dish={name:'蔬菜豆腐飯',grams:450,kcal:700,proteinG:30,fatG:20,carbsG:100};
const jpeg=Buffer.from([255,216,255,1,255,217]);
const reply=(text:string)=>({status:200,data:{candidates:[{content:{parts:[{text}]}}]}});

test('meal score clamps each component, uses slot targets and Taipei wall time',()=>{
  const score=(g=groups,kcal=700,time='12:00',target?:number)=>scoreMeal(g,kcal,'午餐',time,target);
  assert.deepEqual(score(),{balance:60,portion:25,timing:15,total:100});
  for(const key of ['vegetables','fruit','wholeGrains','protein','dairy'] as const){
    for(const [factor,expected] of [[0,52],[0.5,56],[1,60],[2,60]])assert.equal(score({...groups,[key]:groups[key]*factor}).balance,expected);
  }
  for(const key of ['addedSugar','saltyProcessed','friedOrHighSatFat'])assert.equal(score({...groups,[key]:true}).balance,55);
  for(const [servings,expected] of [[0,60],[1,58],[2,55],[3,55]])assert.equal(score({...groups,refinedGrains:servings}).balance,expected);
  for(const [ratio,expected] of [[0,0],[0.25,0],[0.5,13],[0.75,25],[1.25,25],[1.5,13],[1.75,0],[2,0]])assert.equal(score(groups,700*ratio).portion,expected);
  for(const [slot,kcal,time] of [['早餐',500,'05:00'],['午餐',700,'11:00'],['晚餐',600,'20:59'],['點心',200,'07:00']] as const)
    assert.equal(scoreMeal(groups,kcal,slot,time,null).total,100);
  assert.equal(score(groups,350,'12:00',1000).portion,25);
  for(const [time,expected] of [['10:59',10],['14:59',15],['15:00',10],['20:59',10],['21:00',5],['22:59',5],['23:00',0],['04:59',0],['05:00',10]] as const)
    assert.equal(score(groups,700,time).timing,expected);
  assert.equal(dailyAverage([]),null);assert.equal(dailyAverage([0,99]),50);
});

test('recognition retries the other model once on 429 with the same photo, prompt and key',async()=>{
  const valid={groups,dishes:[dish]};
  for(const [first,second] of [['gemma-4-31b-it','gemma-4-26b-a4b-it'],['gemma-4-26b-a4b-it','gemma-4-31b-it']] as const){
    const urls:string[]=[], bodies:(string|undefined)[]=[];
    const result=await recognize(jpeg,'key',first,async spec=>{
      urls.push(spec.url);bodies.push(spec.body);
      assert.equal(spec.headers['x-goog-api-key'],'key');
      return urls.length===1 ? {status:429,data:null} : reply(JSON.stringify(valid));
    });
    assert.deepEqual(result,valid);
    assert.deepEqual(urls,[first,second].map(model=>'https://generativelanguage.googleapis.com/v1beta/models/'+model+':generateContent'));
    assert.equal(bodies[1],bodies[0]);
  }
});

test('recognition stops after two rate limits or one non-retryable response',async()=>{
  for(const [status,code,expectedCalls] of [[429,'rate_limited',2],[403,'auth_expired',1],[500,'invalid_response',1]] as const){
    let calls=0;
    await assert.rejects(recognize(jpeg,'key','gemma-4-31b-it',async()=>{
      calls++;
      assert.ok(calls<=expectedCalls);
      return {status,data:null};
    }),{code});
    assert.equal(calls,expectedCalls);
  }
});

test('recognition rejects malformed JSON, unknown fields and out-of-range facts',async()=>{
  const valid={groups,dishes:[dish]};
  for(const value of ['bad',JSON.stringify({...valid,score:100}),JSON.stringify({...valid,groups:{...groups,fruit:-1}}),
    JSON.stringify({...valid,dishes:[{...dish,grams:5001}]})])
    await assert.rejects(recognize(jpeg,'key','gemma-4-31b-it',async()=>reply(value)),{code:'food_response'});
  assert.deepEqual(await recognize(jpeg,'key','gemma-4-31b-it',async()=>reply(JSON.stringify(valid))),valid);
});

test('approved food grant sends only image and prompt and stores private JPEG, meal, and score',async t=>{
  const h=await harness(t,{PM_MODULES_DIR:fileURLToPath(new URL('../modules/',import.meta.url))});
  const meta={date:'2026-11-26',time:'12:00',slot:'午餐' as const};
  const {headers}=await enroll(h);
  assert.equal((await h.call('/api/food/connection','POST',{key:'private-test-key-012345',model:'gemma-4-26b-a4b-it'},headers)).status,200);
  let sent=0;
  h.food.transport.send=async spec=>{
    sent++;
    assert.deepEqual(spec.hosts,['generativelanguage.googleapis.com']);
    assert.ok(spec.url.endsWith('/gemma-4-26b-a4b-it:generateContent'));
    assert.equal(spec.headers['x-goog-api-key'],'private-test-key-012345');
    const {contents:[{parts:[{text},image]}]}=JSON.parse(spec.body!);
    assert.deepEqual(JSON.parse(spec.body!),{contents:[{parts:[{text},{inline_data:{data:jpeg.toString('base64'),mime_type:'image/jpeg'}}]}]});
    assert.doesNotMatch(text,/2026-11-26|12:00|private-test-key/);
    assert.deepEqual(image.inline_data.data,jpeg.toString('base64'));
    return reply(JSON.stringify({groups,dishes:[dish]}));
  };
  await assert.rejects(h.food.upload(meta,jpeg),{code:'grant_missing'});assert.equal(sent,0);
  const grant=await h.gateway.submit(owner,'system.grant.enable',foodGrant);
  const now=Date.now()+600000;h.gateway.approve(grant.id,grant.payloadHash,now);
  t.mock.method(Date,'now',()=>now);await h.gateway.tick();
  assert.equal(h.food.status().enabled,true);
  const id=crypto.randomUUID();
  const uploadResponse=await h.app.request(h.config.origin+'/api/food/recognize?'+new URLSearchParams(meta),{
    method:'POST',headers:{...headers,Host:h.config.originHost,Origin:h.config.origin,'Content-Type':'image/jpeg','Idempotency-Key':id},body:jpeg
  });
  assert.equal(uploadResponse.status,200);
  const upload=await uploadResponse.json();
  assert.equal((await h.food.upload(meta,jpeg,id)).id,upload.id);
  assert.equal(upload.state,'succeeded');assert.equal(sent,1);
  const day=await h.gateway.read('food.day',{date:meta.date}), m=day.meals[0];
  assert.equal(day.average,100);assert.equal(m.assessment.score.balance,60);
  assert.equal(m.items[0].kcal10,7000);assert.equal(m.items[0].basis.estimated,true);
  const path='/api/food/photo/'+m.id;
  assert.equal((await h.call(path)).status,401);
  assert.deepEqual(Buffer.from(await (await h.call(path,'GET',undefined,headers)).arrayBuffer()),jpeg);
  await h.gateway.submit(owner,'food.meal.edit',{...meta,id:m.id,time:'23:15'});
  assert.deepEqual(await h.gateway.read('food.trend',{date:meta.date,days:'30'}),[{date:meta.date,average:85}]);
  const deleted=await h.gateway.submit(owner,'food.meal.delete',{id:m.id});
  assert.equal((await h.call(path,'GET',undefined,headers)).status,404);
  await h.gateway.undo(deleted.id);
  assert.equal((await h.call(path,'GET',undefined,headers)).status,200);
});

test('barcode lookup validates complete per-100g nutrition before saving',async t=>{
  const product={product_name:'豆奶',serving_quantity:250,serving_quantity_unit:'g',nutriments:{'energy-kcal_100g':50,proteins_100g:2.5,fat_100g:1.2,carbohydrates_100g:6}};
  const code='1234567890123';
  const values=await lookup(code,async spec=>{
    assert.deepEqual(spec.hosts,['world.openfoodfacts.org']);assert.equal(spec.method,'GET');
    assert.equal(spec.body,undefined);assert.ok(spec.url.includes(code+'.json'));
    return {status:1,product};
  });
  assert.deepEqual(values,{name:'豆奶',servingGrams:100,portionGrams:250,kcal10:500,proteinMg:2500,fatMg:1200,carbsMg:6000});
  const h=await harness(t,{PM_MODULES_DIR:fileURLToPath(new URL('../modules/',import.meta.url))});
  await cachedProduct(h.store.db,code,async()=>({status:1,product}));
  const saved=await h.gateway.submit(owner,'food.barcode',{barcode:code});
  assert.equal(saved.state,'succeeded');
  const [food]=await h.gateway.read('food.search');
  assert.equal(food.source,'openfoodfacts');assert.equal(food.servingGrams,100);
  await h.gateway.undo(saved.id);
  assert.deepEqual(await h.gateway.read('food.search'),[]);
  await assert.rejects(lookup(code,async()=>({status:0})),{code:'not_found'});
  await assert.rejects(lookup(code,async()=>({status:1,product:{...product,nutriments:{}}})),{code:'food_nutrition'});
});

import {readFileSync} from 'node:fs';
import {migrateModule} from '../src/db/module-db.ts';

test('score migration preserves old meals, goals and null assessments and can be reopened',async t=>{
  const h=await harness(t);
  const migrations=['0001_init.sql','0002_scores.sql'].map(name=>({name,source:readFileSync(new URL('../modules/food/migrations/'+name,import.meta.url),'utf8')}));
  migrateModule(h.store.path,'food',migrations.slice(0,1));
  h.store.db.exec("INSERT INTO m_food_meals VALUES ('old','2026-10-14','晚餐',NULL,'舊紀錄','[]',18); UPDATE m_food_settings SET kcal10=18000;");
  migrateModule(h.store.path,'food',migrations);
  migrateModule(h.store.path,'food',migrations);
  assert.deepEqual({...h.store.db.prepare('SELECT note,items,updated,assessment FROM m_food_meals').get()},
    {note:'舊紀錄',items:'[]',updated:18,assessment:null});
  assert.equal(h.store.db.prepare('SELECT kcal10 FROM m_food_settings').get()?.kcal10,18000);
});
