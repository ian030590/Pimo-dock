import assert from 'node:assert/strict';
import { symlinkSync,copyFileSync,mkdirSync,writeFileSync,readdirSync } from 'node:fs';
import { join,resolve } from 'node:path';
import test, {type TestContext} from 'node:test';
import { pathToFileURL } from 'node:url';
import { harness,workspace } from '../fixtures/harness.ts';
import { fixtureRelease } from '../fixtures/release.ts';
import { check } from '../fixtures/property.ts';
import { Gateway } from '../../src/core/gateway.ts';
import { Deployments } from '../../src/deployment/deployments.ts';

async function delivery(t:TestContext) {
  const {root,store}=await harness(t);
  for(const dir of ['inbox','tickets','candidates']) mkdirSync(join(root,dir));
  const manifest=join(root,'live.json');
  const gateway=new Gateway(store,0), deploy=new Deployments(store,gateway,root,pathToFileURL(manifest));
  async function receive(id:number,time:number) {
    const sha=id.toString(16).padStart(40,'0');
    writeFileSync(join(root,'inbox',sha+'.tar.gz'),fixtureRelease(sha,[],sha,new Date(time).toISOString()));
    await deploy.intake();
    return deploy.list().find(row=>row.sha===sha)!;
  }
  return {receive,gateway,deploy,manifest,root,store};
}

test('newest candidate wins ties by receipt and a newer live release blocks its ticket',t=>check({
  runs:4,generate:r=>r.int(1,99999)
},async delta=>{
  const {receive,deploy,gateway,manifest,root}=await delivery(t);
  const time=Date.UTC(2027,0);
  await receive(1,time);await receive(2,time+delta);await receive(3,time);const winner=await receive(4,time+delta);
  assert.deepEqual(deploy.list().filter(row=>row.actionState==='pending').map(row=>row.actionId),[winner.actionId]);
  gateway.approve(String(winner.actionId),String(winner.payloadHash),Date.now()+60000);
  writeFileSync(manifest,JSON.stringify({createdAt:new Date(time+delta+1).toISOString()}));
  await gateway.tick();
  assert.deepEqual(readdirSync(join(root,'tickets')),[]);
  assert.equal(deploy.list().find(row=>row.actionId===winner.actionId)?.actionState,'failed');
}));

test('superseded actions never displace real failures in approvals',async t=>{
  const {receive,gateway,manifest}=await delivery(t);
  const time=Date.UTC(2027,0);
  writeFileSync(manifest,JSON.stringify({createdAt:new Date(time+100000).toISOString()}));
  let seq=0;
  const failures:string[]=[];
  await check({runs:12,generate:r=>r.int(1,2)},async skipped=>{
    for(let i=0;i<skipped;i++) await receive(++seq,time+seq);
    const row=await receive(++seq,time+seq);
    gateway.approve(String(row.actionId),String(row.payloadHash),Date.now()+60000);
    await gateway.tick();
    failures.unshift(String(row.actionId));
    assert.deepEqual(new Set(gateway.listApprovals(true).map(a=>a.id)),new Set(failures.slice(0,10)));
  });
});

test('installed label distinguishes manifest minutes and falls back without a manifest',async t=>{
  const {root}=workspace(t), folder=join(root,'src','deployment');
  mkdirSync(folder,{recursive:true});
  copyFileSync('src/deployment/deployments.ts',join(folder,'deployments.ts'));
  for(const dir of ['core','db']) symlinkSync(resolve('src',dir),join(root,'src',dir));
  for(const file of ['archive.ts','ticket.ts']) symlinkSync(resolve('src/deployment',file),join(folder,file));
  symlinkSync(resolve('node_modules'),join(root,'node_modules'));
  writeFileSync(join(root,'package.json'),JSON.stringify({type:'module',version:'1.2.3'}));
  const {installedRelease}=await import(pathToFileURL(join(folder,'deployments.ts')).href);
  assert.equal(installedRelease().version,'1.2.3');
  await check({runs:4,generate:r=>r.int(0,59)},minute=>{
    const local='2026-05-01 00:'+String(minute).padStart(2,'0');
    const createdAt=new Date(Date.UTC(2026,3,30,16,minute)).toISOString();
    writeFileSync(join(root,'PM_RELEASE.json'),JSON.stringify({sha:'a'.repeat(40),createdAt}));
    assert.equal(installedRelease().version,local);
  });
});
