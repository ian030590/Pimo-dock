import assert from 'node:assert/strict';
import { join } from 'node:path';
import { backup } from 'node:sqlite';
import { test } from 'node:test';
import { Audit } from '../../src/core/audit.ts';
import { openDb } from '../../src/db/index.ts';
import { harness } from '../fixtures/harness.ts';

test('an intact older audit image should reveal restoration', {todo:true}, async t => {
  const {root,store} = await harness(t);
  const path = join(root,'earlier.sqlite');
  const head = store.audit.verify();
  await backup(store.db,path);
  store.audit.append({actor:'owner',action:'test',risk:'read',transition:'event',payload_hash:null,summary:'test'});
  assert.equal(store.audit.verify(),head+1);
  const older = openDb(path,true);
  try { assert.throws(()=>new Audit(older,store.key).verify()); }
  finally { older.close(); }
});

test('a recreated vault ID should advance its lifetime generation', {todo:true}, async t => {
  const {store:{vault}} = await harness(t);
  vault.set('entry','a');
  const first = Number(vault.list()[0].version);
  vault.delete('entry');
  vault.set('entry','b');
  assert.ok(Number(vault.list()[0].version) > first);
});
