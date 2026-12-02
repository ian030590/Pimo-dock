import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { owner } from '../../src/core/agents.ts';
import { commitImport, editBank, makePreview, undoBankEdit, undoImport } from '../../src/finance/import.ts';
import { monthReceipt, parseEntry } from '../../src/finance/quick.ts';
import type { AccountSheet } from '../../src/finance/statements.ts';
import { harness } from '../fixtures/harness.ts';

test('import, edit, reimport, locked month and undo for up to three bank legs', async t => {
  const {store:{db}} = await harness(t,{PM_MODULES_DIR:resolve('modules')});
  const day = '2024-02-29', states = new Set<string>();
  const snapshot = () => db.prepare('SELECT account_id,label,kind,direction,amount_milli,fingerprint,transfer_id FROM m_finance_transactions ORDER BY account_id,fingerprint').all();
  let cases = 0;
  function visit(depth:number) {
    const before = snapshot();
    const normalized = JSON.stringify(before.map(r=>({...r,transfer_id:r.transfer_id?before.filter(s=>s.transfer_id === r.transfer_id).map(s=>[s.account_id,s.fingerprint]):null})));
    if (states.has(normalized)) return;
    states.add(normalized);
    const receipt = monthReceipt('2024-02',{db,ledger:true});
    for (const [kind,total] of [['income',receipt.income],['expense',receipt.total]]) {
      assert.equal(Number(total)*1000,before.filter(r=>r.kind === kind).reduce((n,r)=>n+Number(r.amount_milli),0));
    }
    assert.deepEqual(monthReceipt('2024-02',{db,ledger:true,bankLocked:true}).days,[]);
    if (depth === 3) return;
    for (const bank of ['first','fubon'] as const) for (const direction of ['in','out'] as const) for (const amount of [1000,2000]) {
      const ordinal = before.filter(r=>r.account_id === bank && r.direction === direction && r.amount_milli === amount).length;
      const fingerprint = [direction,amount,ordinal].join('/');
      const sheet:AccountSheet = {bank,account:bank,last4:'1234',from:day,to:day,failures:[],rows:[
        {ref:'1-1',row:1,day,time:'12:00',direction,amount,balance:3000,label:'posting',note:'',starred:false,fingerprint}
      ]};
      const insert = () => {
        const p = makePreview(db,'file',[sheet]);
        return commitImport(db,{token:p.token,rows:p.accounts[0].rows.map(({ref,kind})=>({ref,kind}))});
      };
      const batch = insert();
      assert.equal(batch.result.inserted,1);
      assert.equal(insert().result.inserted,0);
      const candidates = before.filter(r=>r.account_id !== bank && r.amount_milli === amount &&
        r.direction !== direction && !r.transfer_id);
      const saved = snapshot();
      const current = db.prepare('SELECT id,transfer_id FROM m_finance_transactions WHERE account_id=? AND fingerprint=?').get(bank,fingerprint)!;
      assert.equal(!!current.transfer_id,candidates.length === 1);
      if (current.transfer_id) assert.deepEqual(saved.filter(r=>r.transfer_id === current.transfer_id).map(r=>r.direction).sort(),['in','out']);
      const edit = editBank(db,{id:String(current.id),label:'edited',kind:'expense'});
      assert.equal(snapshot().find(r=>r.account_id === bank && r.fingerprint === fingerprint)!.label,'edited');
      undoBankEdit(db,edit.undo);
      assert.deepEqual(snapshot(),saved);
      visit(depth+1);
      undoImport(db,batch.undo);
      assert.deepEqual(snapshot(),before);
      cases++;
    }
  }
  visit(0);
  t.diagnostic(`${states.size} normalized ledgers, ${cases} import/edit/undo cases`);
});

test('quick double-edit undo compares the current expense to the saved after-image', async t => {
  const {gateway} = await harness(t,{PM_MODULES_DIR:resolve('modules')});
  for (const first of ['2','3']) for (const second of ['2','3']) {
    const added = await gateway.submit(owner,'quick.add',{text:'coffee 1'});
    const {id,day} = added.result as {id:string;day:string};
    const edit = (amount:string) => gateway.submit(owner,'quick.edit-expense',{id,day,label:'coffee',amount});
    const prior = await edit(first);
    assert.equal((await edit(second)).state,'succeeded');
    const undone = await gateway.undo(prior.id);
    assert.equal(undone.error,first === second?null:'action_conflict');
    const month = await gateway.read('quick.month',{month:day.slice(0,7)});
    assert.equal(month.days.flatMap((d:{lines:{id:string;amount:string}[]})=>d.lines).find((r:{id:string})=>r.id === id).amount,first === second?'1':second);
  }
  t.diagnostic('4 successive edit pairs');
});

test('quick numeric suffixes distinguish exponent and fraction from supported amounts', t => {
  for (const label of ['coffee','咖啡']) for (const a of [1,2]) for (const b of [1,2]) {
    for (const sep of ['e','E','/']) assert.equal(parseEntry(label+' '+a+sep+b).kind,'todo');
    for (const space of ['', ' ']) assert.equal(parseEntry(label+space+a+','+String(b).padStart(3,'0')).amount_milli,(a*1000+b)*1000);
  }
  t.diagnostic('40 numeric suffix cases');
});

function bankSheet(slot:number):AccountSheet {
  const bank = slot === 1?'fubon':'first', direction = slot === 1?'in':'out';
  const day = '2024-02-29';
  return {bank,account:bank,last4:'1234',from:day,to:day,failures:[],rows:[
    {ref:'1-1',row:1,day,time:'12:00',direction,amount:1000,balance:3000,label:'posting',note:'',starred:false,fingerprint:String(slot)}
  ]};
}

test('all import and undo interleavings conserve surviving transfer legs', async t => {
  const {store:{db}} = await harness(t,{PM_MODULES_DIR:resolve('modules')});
  const seen = new Set<string>(), receipts:(ReturnType<typeof commitImport>['undo']|undefined)[] = [];
  let edges = 0;
  function walk(slots:number[]) {
    const rows = db.prepare('SELECT fingerprint,kind,transfer_id FROM m_finance_transactions ORDER BY fingerprint').all();
    const surviving = slots.flatMap((s,i)=>s === 1?[String(i)]:[]);
    assert.deepEqual(rows.map(r=>r.fingerprint),surviving);
    const paired = rows.filter(r=>r.transfer_id !== null);
    assert.ok(!paired.length || (paired.length === 2 && paired[0].transfer_id === paired[1].transfer_id &&
      paired.some(r=>r.fingerprint === '1')));
    assert.deepEqual(rows.map(r=>r.kind),rows.map(r=>r.transfer_id?'transfer':r.fingerprint === '1'?'income':'expense'));
    const key = JSON.stringify([slots,paired.map(r=>r.fingerprint)]);
    if (seen.has(key)) return;
    seen.add(key);
    for (const [i,state] of slots.entries()) {
      if (state === 2) continue;
      const tables = ['m_finance_accounts','m_finance_imports','m_finance_transactions'];
      const snapshot = tables.map(table=>db.prepare('SELECT * FROM '+table).all());
      const prior = receipts[i];
      if (state === 0) {
        const preview = makePreview(db,'file',[bankSheet(i)]);
        receipts[i] = commitImport(db,{token:preview.token,rows:preview.accounts[0].rows.map(({ref,kind})=>({ref,kind}))}).undo;
      } else undoImport(db,receipts[i]!);
      const next = slots.slice();
      next[i]++;
      walk(next);
      receipts[i] = prior;
      for (const table of tables.toReversed()) db.exec('DELETE FROM '+table);
      for (const [j,table] of tables.entries()) for (const row of snapshot[j])
        db.prepare('INSERT INTO '+table+' VALUES('+Object.keys(row).map(()=>'?').join(',')+')').run(...Object.values(row));
      edges++;
    }
  }
  walk([0,0,0]);
  t.diagnostic(`${seen.size} normalized import/undo states, ${edges} edges`);
});

test('undoing an import preserves a subsequent bank edit', async t => {
  const {store:{db}} = await harness(t,{PM_MODULES_DIR:resolve('modules')});
  const preview = makePreview(db,'file',[bankSheet(0)]);
  const {undo} = commitImport(db,{token:preview.token,rows:[{ref:'1-1',kind:'expense'}]});
  const id = String(db.prepare('SELECT id FROM m_finance_transactions').get()!.id);
  editBank(db,{id,label:'corrected',kind:'expense'});
  assert.throws(()=>undoImport(db,undo),{code:'action_conflict'});
  assert.equal(db.prepare('SELECT label FROM m_finance_transactions WHERE id=?').get(id)?.label,'corrected');
});

test('multi-batch import checks every row before undo and accepts restored edits and legacy receipts', async t => {
  const {store:{db}} = await harness(t,{PM_MODULES_DIR:resolve('modules')});
  const snapshot = () => ['imports','transactions'].map(table=>db.prepare('SELECT * FROM m_finance_'+table+' ORDER BY id').all());
  for (const paired of [false,true]) {
    const sheets = [bankSheet(0),bankSheet(1)];
    sheets[1].rows[0].ref = '2-1';
    if (!paired) sheets[1].rows[0].amount++;
    const preview = makePreview(db,'file',sheets);
    const {undo} = commitImport(db,{token:preview.token,rows:preview.accounts.flatMap(a=>a.rows.map(({ref,kind})=>({ref,kind})))});
    assert.equal(undo.batches.length,2);
    const id = undo.rows[1].id;
    const edit = editBank(db,{id,label:'posting',kind:paired?'income':'expense'});
    const edited = snapshot();
    assert.throws(()=>undoImport(db,undo),{code:'action_conflict'});
    assert.deepEqual(snapshot(),edited);
    undoBankEdit(db,edit.undo);
    undoImport(db,undo);
    assert.deepEqual(snapshot(),[[],[]]);
  }
  const preview = makePreview(db,'file',[bankSheet(0)]);
  const {undo} = commitImport(db,{token:preview.token,rows:[{ref:'1-1',kind:'expense'}]});
  db.prepare('DELETE FROM m_finance_transactions WHERE id=?').run(undo.rows[0].id);
  assert.throws(()=>undoImport(db,undo),{code:'action_conflict'});
  undoImport(db,undo.batches);
  assert.deepEqual(snapshot(),[[],[]]);
});
