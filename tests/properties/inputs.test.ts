import test from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../fixtures/property.ts';
import { deposit, esunRows } from '../fixtures/deposits.ts';
import { parseDeposits } from '../../src/finance/statements.ts';
import { readStatement } from '../../src/finance/workbook.ts';
import { parseEntry } from '../../src/finance/quick.ts';
import { verify } from '../../src/core/research-rag.ts';
import { recognize, models } from '../../modules/food/services.ts';
import { releaseLabel, verifyRelease } from '../../src/deployment/archive.ts';
import { fixtureRelease } from '../fixtures/release.ts';

test('incoming fee preserves a reconciled credit in either order', () => check({
  runs: 8, generate: r => ({ credit: r.int(1,9999), fee: r.int(1,60), opening: r.int(1,9999) })
}, ({credit,fee,opening}) => {
  const first = [...esunRows[0]];
  first[6] = opening;
  const rows = [first, ['2026/03/05','12:20:00','跨行轉',null,fee,credit,opening+credit]];
  for (const order of [rows, rows.toReversed()]) {
    const [s] = parseDeposits(readStatement(deposit('esun',order)));
    assert.deepEqual(s.failures, []);
    const row = s.rows.find(r => r.day === '2026-03-05')!;
    assert.deepEqual([row.direction,row.amount,row.balance], ['in',credit*1000,(opening+credit)*1000]);
  }
}));

test('unsupported amount syntax remains a todo', () => check({
  runs: 16, generate: r => r.int(1,999), shrink: n => n > 1 ? [1] : []
}, n => {
  for (const sep of ['e','E','/']) {
    const text = 'coffee '+n+sep+(n+1);
    assert.deepEqual(parseEntry(text), {kind:'todo',label:text,amount_milli:null});
  }
}));

test('verified citations need ten normalized code points', () => check({
  runs: 8, generate: r => r.pick(['𠀀','Ａ','甲'])
}, char => {
  for (const length of [1,5,9,10,11]) {
    const quote = Array(length).fill(char).join(' ');
    const item = {text:'結論',basis:'literature',citations:[{passage:1,quote}]};
    const doc = verify({title:'摘要',sections:[{heading:'結果',items:[item]}]},
      [{key:'BOOK0001',title:'書',creators:[],year:'',DOI:'',attachment:null,page:1,text:char.repeat(length)}]);
    assert.equal(doc.sections[0].items[0].citations[0].verified,length>=10);
  }
}));

test('rate limit retries once with identical payload on the other model', () => check({
  runs: 6, generate: r => ({model:r.pick(models.options), payload:String(r.int(0,99999))})
}, async ({model,payload}) => {
  const meal={groups:{vegetables:1,fruit:0,wholeGrains:0,protein:1,dairy:0,refinedGrains:0,
    addedSugar:false,saltyProcessed:false,friedOrHighSatFat:false},
    dishes:[{name:payload,grams:100,kcal:200,proteinG:5,fatG:3,carbsG:20}]};
  const success={candidates:[{content:{parts:[{text:JSON.stringify(meal)}]}}]};
  for (const trace of [[403],[200],[429,500],[429,200],[429,429]]) {
    const calls: {url:string;body?:string}[] = [];
    const result=recognize(Buffer.from(payload),'fixture',model,async spec => {
      calls.push(spec);
      const status=trace[calls.length-1];
      return {status,data:status===200?success:null};
    });
    const final=trace.at(-1);
    if(final===200) assert.deepEqual(await result,meal);
    else await assert.rejects(result,{code:final===403?'auth_expired':final===429?'rate_limited':'invalid_response'});
    const names = trace.length===1 ? [model] : [model,models.options.find(m=>m!==model)];
    assert.deepEqual(calls.map(c=>c.url.split('/').at(-1)),names.map(m=>m+':generateContent'));
    assert.ok(calls.every(c=>c.body===calls[0].body && c.body?.includes(Buffer.from(payload).toString('base64'))));
  }
}));

test('release label is the Taipei civil minute', () => check({
  runs: 24, generate: r => Date.UTC(2026,r.int(0,11),r.int(1,31),15,r.int(55,65),r.int(0,59))
}, ms => assert.equal(releaseLabel(new Date(ms).toISOString()),new Date(ms+8*3600000).toISOString().slice(0,16).replace('T',' '))));

test('release accepts direct vendor tarballs only', () => check({
  runs: 5, generate: r => 'package-'+r.int(0,999)
}, name => {
  const sha='a'.repeat(40);
  const file=(path:string,type='0')=>fixtureRelease(sha,[{path:'vendor/',type:'5'},...(path.includes('/sub/')?[{path:'vendor/sub/',type:'5'}]:[]),{path,type,text:'package bytes'}]);
  assert.equal(verifyRelease(file('vendor/'+name+'.tgz'),sha).sha,sha);
  for (const path of ['vendor/sub/'+name+'.tgz','vendor/'+name+'.txt']) assert.throws(()=>verifyRelease(file(path),sha));
  assert.throws(()=>verifyRelease(file('vendor/'+name+'.tgz','2'),sha));
}));

test('a failing generated case replays and shrinks to the same witness',async()=>{
  async function replay() {
    const values:number[]=[];
    const options={seed:72,runs:8,generate:(r:import('../fixtures/property.ts').Rng)=>r.int(10,999),
      shrink:(n:number)=>n>2?[1,2]:[]};
    let example=0;
    await assert.rejects(check(options,n=>{
      values.push(n);
      if(values.length===1) example=n;
      assert.ok(n<2);
    }),e=>e instanceof Error && e.message==='seed='+Number(process.env.PIMO_TEST_SEED??72)+' case=0 original='+example+' shrunk=2');
    return values;
  }
  assert.deepEqual(await replay(),await replay());
  await assert.rejects(check({runs:1,generate:()=>7},()=>false),/case=0 original=7 shrunk=7/);
});
