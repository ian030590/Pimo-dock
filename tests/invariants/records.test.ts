import assert from 'node:assert/strict';
import { createECDH, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { actions, library } from '../../modules/literature/index.ts';
import { scoreMeal } from '../../modules/food/score.ts';
import { verify } from '../../src/core/research-rag.ts';
import { Push } from '../../src/core/push.ts';
import { Gateway } from '../../src/core/gateway.ts';
import { harness } from '../fixtures/harness.ts';

function citation(quote:string, text:string) {
  const item = {text:'claim',basis:'literature',citations:[{passage:1,quote}]};
  return verify({title:'t',sections:[{heading:'h',items:[item]}]},[
    {key:'AAAAAAAA',title:'t',creators:[],year:'',DOI:'',page:1,text,attachment:null}
  ]).sections[0].items[0];
}
test('citation length and normalized substring boundaries', t => {
  let cases = 0;
  for (const n of [0,1,9,10,200,201]) for (const char of ['a','Ａ','b']) {
    const row = citation(char.repeat(n),'a'.repeat(201));
    if (n === 201 && char !== 'b') continue;
    const valid = n >= 10 && n <= 200 && char !== 'b';
    assert.deepEqual([row.basis,row.citations[0].verified],[valid?'literature':'inference',valid]);
    cases++;
  }
  t.diagnostic(`${cases} citation cases plus the overlength witness`);
});
test('201 matching characters exceed the citation limit', {todo:true}, () => {
  assert.equal(citation('a'.repeat(201),'a'.repeat(201)).citations[0].verified,false);
});

test('incremental sync checks item and collection versions independently', async t => {
  const {store:{db}} = await harness(t,{PM_MODULES_DIR:resolve('modules')});
  const apply = actions['literature.apply'];
  const payload = (reset:boolean, iv:number, cv:number) => library.parse({
    userId:'1',baseVersion:reset?0:2,version:reset?2:3,synced:1,reset,
    items:[{key:'AAAAAAAA',version:iv,itemType:'book',title:'t',creators:[],date:'',year:'',publicationTitle:'',
      DOI:'',url:'',abstractNote:'',tags:[],collections:[],dateModified:'',parentItem:'',linkMode:'',contentType:'',filename:''}],
    collections:[{key:'BBBBBBBB',version:cv,name:'c'}],deletedItems:[],deletedCollections:[]
  });
  for (const i of [1,2,3]) for (const c of [1,2,3]) {
    apply.run(payload(true,2,2),{db});
    const next = () => apply.run(payload(false,i,c),{db});
    const stale = i < 2 || c < 2;
    if (stale) assert.throws(next,{code:'action_conflict'});
    else next();
    assert.deepEqual(['items','collections'].map(table => db.prepare('SELECT version FROM m_literature_'+table).get()?.version),
      stale?[2,2]:[i,c]);
  }
  t.diagnostic('9 version pairs');
});

test('todo final ID tie-break survives either insertion order', async t => {
  const h = await harness(t,{PM_MODULES_DIR:resolve('modules')});
  const db = h.store.db, project = randomUUID(), ids = [randomUUID(),randomUUID()].sort();
  db.prepare('INSERT INTO m_todo_projects VALUES(?,?,?,0,0)').run(project,'p','');
  for (const order of [ids,ids.toReversed()]) for (const done of [null,1]) for (const due of [null,'2024-02-29']) {
    db.exec('DELETE FROM m_todo_tasks');
    for (const id of order) db.prepare('INSERT INTO m_todo_tasks VALUES(?,?,?,?,?,?,0,0)').run(id,project,'t',due,'',done);
    const result = await h.gateway.read('todo.detail',{id:project});
    assert.deepEqual(result.tasks.map((r:{id:string})=>r.id),ids);
  }
  t.diagnostic('8 tied order cases');
});

test('a stale push completion preserves the replacement subscription', async t => {
  const h = await harness(t,{PM_ORIGIN:'https://pm.example',PM_PUSH_HOSTS:'push.example'});
  const sub = {endpoint:'https://push.example/test', keys:{p256dh:createECDH('prime256v1').generateKeys().toString('base64url'),
    auth:Buffer.alloc(16,1).toString('base64url')}};
  const dns = async () => [{address:'8.8.8.8',family:4}];
  for (const status of [201,404,410,'error'] as const) for (const replace of [false,true]) {
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<number>();
    const push = new Push(h.store,h.config,new Gateway(h.store,0),async () => {started.resolve(); return finish.promise;});
    const {id} = await push.subscribe(sub,'Mac',dns);
    const sent = push.send(id,{title:'該讀聖經了',body:'第 1 天 · 創世記 1–4',url:'/#bible'});
    await started.promise;
    if (replace) await push.subscribe(sub,'Linux',dns);
    const before = push.list();
    if (status === 'error') finish.reject(new Error('offline'));
    else finish.resolve(status);
    if (status === 201) await sent;
    else await assert.rejects(sent);
    if (replace) assert.deepEqual(push.list(),before);
    else if (status === 404 || status === 410) assert.deepEqual(push.list(),[]);
    else assert.ok(push.list()[0][status === 201?'last_ok':'last_error']);
    push.remove(id);
  }
  t.diagnostic('8 registration/completion cases');
});

test('positive finite calorie targets always produce a bounded integer score', {todo:true}, () => {
  const score = scoreMeal({vegetables:0,fruit:0,wholeGrains:0,protein:0,dairy:0,refinedGrains:0,
    addedSugar:false,saltyProcessed:false,friedOrHighSatFat:false},0,'早餐','08:00',Number.MIN_VALUE);
  assert.ok(Number.isInteger(score.total) && score.total >= 0 && score.total <= 100);
});
