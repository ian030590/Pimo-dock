import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { owner, createAgent, authenticateAgent } from '../../src/core/agents.ts';
import { harness } from '../fixtures/harness.ts';

test('gateway actor/key/payload replay matrix', async t => {
  const h = await harness(t);
  h.gateway.register('demo.write',{risk:'high',schema:z.number(),describe:String,run:()=>({})},'high');
  const actors = [owner,authenticateAgent(h.store,'Bearer '+createAgent(h.store,'other',['demo.write']))];
  let cases = 0;
  for (const first of actors) for (const k of ['1','2']) for (const value of [0,1]) {
    h.store.db.exec('DELETE FROM actions');
    const original = await h.gateway.submit(first,'demo.write',value,k);
    for (const second of actors) for (const key of ['1','2']) for (const v of [0,1]) {
      const same = first.id === second.id && k === key;
      const replay = h.gateway.submit(second,'demo.write',v,key);
      if (same && v !== value) await assert.rejects(replay,{code:'idempotency_conflict'});
      else {
        const result = await replay;
        assert.equal(result.id === original.id,same);
        if (!same) h.store.db.prepare('DELETE FROM actions WHERE id=?').run(result.id);
      }
      cases++;
    }
  }
  t.diagnostic(`${cases} submission pairs`);
});

test('reachable high-risk states across approval and execution deadlines', async t => {
  const h = await harness(t,{PM_APPROVAL_DELAY_MS:'10'});
  let now = Date.now(), effects = 0, cases = 0;
  t.mock.method(Date,'now',()=>now);
  h.gateway.register('demo.write',{risk:'high',schema:z.number(),describe:String,run:()=>{ effects++; return {}; }},'high');
  const action = await h.gateway.submit(owner,'demo.write',0,'one');
  const db = h.store.db, row = () => db.prepare('SELECT * FROM actions WHERE id=?').get(action.id)!;
  const queue = [row()], seen = new Set<string>();
  for (const state of queue) {
    const key = String(state.state);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const offset of [-1,0,1]) for (const op of ['approve','reject','cancel','tick','recover','undo','replay']) {
      db.exec('DELETE FROM actions');
      db.prepare('INSERT INTO actions VALUES('+Object.keys(state).map(()=>'?').join(',')+')').run(...Object.values(state));
      now = Number(state.due ?? state.created)+offset;
      effects = 0;
      const expired = key === 'pending' && offset >= 0 && ['approve','reject','cancel','tick'].includes(op);
      let expected = expired?'expired':key, conflict = false;
      if (op === 'approve' || op === 'reject') {
        if (expected === 'pending') expected = op === 'approve'?'scheduled':'rejected';
        else conflict = true;
      } else if (op === 'cancel') {
        if (key === 'scheduled' && offset < 0) expected = 'cancelled';
        else conflict = true;
      } else if (op === 'tick' && key === 'scheduled' && offset >= 0) expected = 'succeeded';
      else if (op === 'undo') conflict = true;
      const step = async () => {
        switch (op) {
          case 'approve': return h.gateway.approve(action.id,action.payloadHash,now+1);
          case 'reject': case 'cancel': return h.gateway.decide(action.id,op);
          case 'recover': return h.gateway.recover();
          case 'undo': return h.gateway.undo(action.id);
          case 'replay': return h.gateway.submit(owner,'demo.write',0,'one');
          case 'tick': return Promise.all([h.gateway.tick(),h.gateway.tick()]);
        }
      };
      if (conflict) await assert.rejects(step(),{code:'action_conflict'});
      else await step();
      const next = row();
      assert.equal(next.state,expected,[key,offset,op].join('/'));
      assert.equal(effects,Number(expected === 'succeeded' && key !== expected));
      if (!seen.has(String(next.state))) queue.push(next);
      cases++;
    }
  }
  assert.equal(seen.size,6);
  t.diagnostic(`${seen.size} states, ${cases} edges`);
});

test('recover at either side of a reversible action or undo effect', async t => {
  for (const phase of ['run','undo']) for (const after of [false,true]) {
    const h = await harness(t);
    let effects = 0;
    const pause = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
    const effect = async (where:string) => {
      const delta = where === 'run'?1:-1;
      if (where !== phase) { effects+=delta; return; }
      if (after) effects+=delta;
      entered.resolve();
      await pause.promise;
      if (!after) effects+=delta;
    };
    h.gateway.register('demo.change',{schema:z.null(),risk:'reversible',describe:()=>'change',
      run:async()=>{await effect('run'); return {undo:1};},undo:()=>effect('undo')},'reversible');
    const submit = h.gateway.submit(owner,'demo.change',null,'key');
    const flight = phase === 'run'?submit:h.gateway.undo((await submit).id);
    await entered.promise;
    h.gateway.recover();
    const row = h.store.db.prepare('SELECT state,undo_state FROM actions').get()!;
    assert.deepEqual([row.state,row.undo_state,effects],['needs_attention',phase === 'undo'?'needs_attention':null,
      phase === 'run'?Number(after):Number(!after)]);
    await h.gateway.tick();
    pause.resolve();
    await flight;
  }
  t.diagnostic('4 interrupted action/undo states');
});

test('step-up deadline and payload hash jointly gate approval', async t => {
  const h = await harness(t), now = Date.now();
  t.mock.method(Date,'now',()=>now);
  h.gateway.register('demo.write',{risk:'high',schema:z.null(),describe:()=>'change',run:()=>({})},'high');
  for (const offset of [-1,0,1]) for (const matches of [false,true]) {
    const row = await h.gateway.submit(owner,'demo.write',null);
    const approve = ()=>h.gateway.approve(row.id,matches?row.payloadHash:'wrong',now+offset);
    if (offset <= 0) assert.throws(approve,{code:'step_up'});
    else if (!matches) assert.throws(approve,{code:'hash_mismatch'});
    else assert.equal(approve().state,'scheduled');
    assert.equal(h.gateway.get(owner,row.id).state,offset > 0 && matches?'scheduled':'pending');
  }
  t.diagnostic('6 step-up/hash cases');
});
