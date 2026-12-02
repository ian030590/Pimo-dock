import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { Gateway } from '../../src/core/gateway.ts';
import { archiveDigest } from '../../src/deployment/archive.ts';
import { Deployments } from '../../src/deployment/deployments.ts';
import { fixtureRelease } from '../fixtures/release.ts';
import { harness } from '../fixtures/harness.ts';

test('two deployment candidates in every arrival, release time and first approval stage', async t => {
  t.mock.method(Date,'now',()=>1700000000000);
  let cases = 0;
  const states = new Set<string>();
  for (const order of ['ab','ba']) for (const relation of [-1,0,1]) for (const stage of [0,1,2]) {
    const h = await harness(t), root = join(h.root,'delivery');
    for (const dir of ['inbox','candidates','tickets']) mkdirSync(join(root,dir),{recursive:true});
    const gateway = new Gateway(h.store,0);
    const deliveries = new Deployments(h.store,gateway,root,pathToFileURL(join(root,'PM_RELEASE.json')));
    for (const [i,letter] of [...order].entries()) {
      const sha = letter.repeat(40);
      const time = new Date(Date.UTC(2024,1,29) + (letter === 'b'?relation:0)).toISOString();
      writeFileSync(join(root,'inbox',sha+'.tar.gz'),fixtureRelease(sha,[],sha,time));
      await deliveries.intake();
      if (i === 0 && stage) {
        const [row] = deliveries.list();
        gateway.approve(String(row.actionId),String(row.payloadHash),Date.now()+1000);
        if (stage === 2) await gateway.tick();
      }
    }
    const winner = (relation === 0?order[1]:relation > 0?'b':'a').repeat(40);
    for (const row of deliveries.list()) {
      assert.equal(row.actionState,row.sha === winner ?
        (winner[0] === order[0] ? ['pending','scheduled','succeeded'][stage] : 'pending') : 'cancelled');
    }
    assert.deepEqual(readdirSync(join(root,'candidates')),[winner+'.tar.gz']);
    states.add(JSON.stringify(deliveries.list().map(r=>[r.sha,r.actionState]).sort()));
    cases++;
  }
  t.diagnostic(`${cases} orders, ${states.size} distinct durable outcomes`);
});

test('retry intake after a failed state write yields one pending winner', async t => {
  const writes = [['deployments','INSERT'],['actions','INSERT'],['deployments','UPDATE'],['actions','UPDATE'],['audit','INSERT']];
  for (const [table,operation] of writes) {
    const h = await harness(t), root = join(h.root,'delivery'), db = h.store.db;
    for (const dir of ['inbox','candidates','tickets']) mkdirSync(join(root,dir),{recursive:true});
    const deliveries = new Deployments(h.store,new Gateway(h.store,0),root,pathToFileURL(join(root,'manifest')));
    const deliver = (letter:string) => {
      const sha = letter.repeat(40);
      writeFileSync(join(root,'inbox',sha+'.tar.gz'),fixtureRelease(sha));
      return deliveries.intake();
    };
    await deliver('a');
    db.exec(`CREATE TEMP TRIGGER fault BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT,'injected write failure'); END`);
    await assert.rejects(deliver('b'),/injected write failure/);
    db.exec('DROP TRIGGER fault');
    await deliveries.intake();
    assert.deepEqual(deliveries.list().map(r=>[String(r.sha)[0],r.actionState]).sort(),[['a','cancelled'],['b','pending']]);
  }
  t.diagnostic('5 intake write-failure classes');
});

test('failed deployment records roll back and retry from the previous state', async t => {
  let cases = 0;
  for (const terminal of ['live','rolled_back','failed'] as const) for (const table of ['deployments','audit']) {
    const h = await harness(t), root = join(h.root,'delivery'), db = h.store.db;
    for (const dir of ['inbox','candidates','tickets']) mkdirSync(join(root,dir),{recursive:true});
    const gateway = new Gateway(h.store,0);
    const deliveries = new Deployments(h.store,gateway,root,pathToFileURL(join(root,'manifest')));
    const sha = 'a'.repeat(40), bytes = fixtureRelease(sha), digest = archiveDigest(bytes);
    writeFileSync(join(root,'inbox',sha+'.tar.gz'),bytes);
    await deliveries.intake();
    const [row] = deliveries.list(), id = String(row.actionId);
    gateway.approve(id,String(row.payloadHash),Date.now()+10000);
    await gateway.tick();
    for (const state of ['activating',terminal] as const) {
      const prior = deliveries.list(), head = h.store.audit.verify();
      db.exec(`CREATE TEMP TRIGGER fault BEFORE ${table === 'audit'?'INSERT':'UPDATE'} ON ${table} BEGIN SELECT RAISE(ABORT,'write failed'); END`);
      const record = ()=>deliveries.record(sha,digest,id,state,'');
      assert.throws(record,/write failed/);
      assert.deepEqual(deliveries.list(),prior);
      assert.equal(h.store.audit.verify(),head);
      db.exec('DROP TRIGGER fault');
      record();
      assert.equal(deliveries.list()[0].state,state);
      assert.throws(record,{code:'action_conflict'});
      cases++;
    }
  }
  t.diagnostic(`${cases} activation/terminal write failures and retries`);
});
