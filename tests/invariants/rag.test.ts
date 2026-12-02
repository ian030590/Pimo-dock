import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { resolve } from 'node:path';
import { RagIndex } from '../../src/core/rag-index.ts';
import { harness } from '../fixtures/harness.ts';

function pdf(text:string) {
  const stream = 'BT /F 12 Tf 30 100 Td ('+text+') Tj ET';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>','<< /Length '+stream.length+' >>\nstream\n'+stream+'\nendstream'];
  let data = '%PDF-1.4\n';
  const offsets = objects.map((o,i)=>{const pos = data.length; data += (i+1)+' 0 obj\n'+o+'\nendobj\n'; return pos;});
  return Buffer.from(data+'xref\n0 6\n0000000000 65535 f \n'+offsets.map(p=>String(p).padStart(10,'0')+' 00000 n \n').join('')+
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+data.length+'\n%%EOF');
}
test('attachment replacement and removal while download or extraction is outstanding', async t => {
  const {store:{db},gateway} = await harness(t);
  const manifest = (version:number)=>JSON.stringify([{key:'FILE0001',version}]);
  const insert = db.prepare("INSERT INTO rag_documents VALUES('BOOK0001','hash','{}',?,'pending',1,'[]')");
  let cases = 0;
  for (const phase of ['download','extract']) for (const change of ['keep','replace','undo','disable','reenable']) {
    insert.run(manifest(1));
    const started = Promise.withResolvers<void>(), download = Promise.withResolvers<{data:Buffer}>();
    let enabled = true, reads = 0;
    const index = new RagIndex(db,gateway,async()=>{
      if (++reads > 1) return {data:pdf('second')};
      started.resolve(); return download.promise;
    },()=>enabled);
    index.start();
    await started.promise;
    if (phase === 'extract') {
      download.resolve({data:pdf('first')});
      await yieldTurn();
    }
    if (change === 'replace') db.prepare('UPDATE rag_documents SET attachments=?').run(manifest(2));
    if (change === 'undo') db.exec('DELETE FROM rag_documents');
    if (change === 'disable' || change === 'reenable') enabled = false;
    if (change === 'reenable') enabled = true;
    if (phase === 'download') download.resolve({data:pdf('first')});
    const work = Reflect.get(index,'work') as Promise<void>;
    await work;
    await index.stop();
    const expected = change === 'undo' || change === 'disable'?[]:[change === 'replace'?'second':'first'];
    assert.deepEqual(db.prepare('SELECT text FROM rag_chunks').all().map(r=>String(r.text).trim()),expected);
    db.exec('DELETE FROM rag_fts; DELETE FROM rag_documents');
    cases++;
  }
  t.diagnostic(`${cases} attachment interleavings`);
});

test('lease identity and exclusive expiry are rechecked at completion', async t => {
  const h = await harness(t,{PM_MODULES_DIR:resolve('modules')});
  let now = Date.now();
  t.mock.method(Date,'now',()=>now);
  const db = h.store.db;
  for (const offset of [-1,0,1]) for (const replace of [false,true]) {
    const id = randomUUID(), lease = randomUUID(), expires = now+10;
    db.prepare(`INSERT INTO rag_jobs(id,topic,kind,engine,scope,prompt,context,stage,status,created,lease,expires)
      VALUES(?,'topic','notes','codex','topic','','{}','expand','expanding',0,?,?)`).run(id,lease,expires);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const read = t.mock.method(h.gateway,'read',async()=>{entered.resolve();await release.promise;return {literature:[]};});
    const refresh = t.mock.method(h.rag.index,'refresh',async()=>{});
    const flight = h.rag.complete(id,{ok:true,output:{terms:['x']},lease});
    await entered.promise;
    now = expires+offset;
    if (replace) db.prepare('UPDATE rag_jobs SET lease=? WHERE id=?').run(randomUUID(),id);
    release.resolve();
    await flight;
    assert.equal(db.prepare('SELECT status FROM rag_jobs WHERE id=?').get(id)!.status,offset < 0 && !replace?'failed':'expanding');
    read.mock.restore(); refresh.mock.restore();
  }
  t.diagnostic('6 lease/expiry cases');
});
