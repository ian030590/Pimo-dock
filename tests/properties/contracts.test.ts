import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { check } from '../fixtures/property.ts';
import { harness,enroll,workspace } from '../fixtures/harness.ts';

const source=(file:string)=>readFileSync(file,'utf8');
const problems=await import(new URL('../../public/problem.js',import.meta.url).href);

test('ordinary and credential cancellations retain their context',()=>check({
  runs:6,generate:r=>'message '+r.int(0,99999)
},message=>{
  for(const name of ['AbortError','NotAllowedError']) {
    const error=new DOMException(message,name);
    const generic=problems.browserProblem(error), credential=problems.passkeyProblem(error);
    assert.deepEqual([generic.technical.code,credential.technical.code],[name,name]);
    assert.match(credential.what,/通行密鑰/);
    assert.doesNotMatch(generic.what,/通行密鑰/);
    assert.equal(problems.browserProblem(credential),credential);
  }
  for(const method of ['get','create']) assert.match(source('public/setup.js'),new RegExp('credentials\\.'+method+'\\([^\\n]*passkeyProblem'));
  assert.match(source('public/app.js'),/credentials\.get\([^]*?catch \(error\) \{ throw passkeyProblem\(error\)/);
}));

test('approval push replaces tagged notifications and both approval surfaces clear them',()=>check({
  runs:5,generate:r=>r.int(1,8)
},async count=>{
  const tags=Array.from({length:count},()=> 'approvals').concat('bible');
  const handlers=new Map();
  const registration={
    getNotifications:async ({tag}:{tag:string})=>tags.filter(t=>t===tag).map(t=>({close:()=>tags.splice(tags.indexOf(t),1)})),
    showNotification:async (_:string,opts:{tag:string})=>tags.push(opts.tag)
  };
  runInNewContext(source('public/sw.js'),{self:{registration,addEventListener:handlers.set.bind(handlers)}});
  let pending:Promise<void>|undefined;
  handlers.get('push')({data:{json:()=>({title:'核可',url:'/#approvals'})},waitUntil:(p:Promise<void>)=>{pending=p;}});
  await pending;
  assert.deepEqual(tags,['bible','approvals']);
  for(const page of ['app','deploy']) {
    const js=source('public/'+page+'.js');
    assert.match(js,/void clearApprovals\(\)/);
    tags.push('approvals');
    await runInNewContext('('+js.match(/async function clearApprovals\(\) \{[^]*?\n\}/)![0]+')()',
      {navigator:{serviceWorker:{getRegistration:async()=>registration}}});
    assert.deepEqual(tags,['bible']);
  }
}));

test('all installation surfaces reference same-origin PNGs of the declared size',()=>{
  for(const entry of ['app','setup','deploy']) {
    const html=source('public/'+entry+'.html');
    const href=(rel:string)=>html.match(new RegExp('<link rel="'+rel+'" href="([^"]+)"'))![1];
    function path(url:string) {assert.match(url,/^\/[\w.-]+$/);return 'public'+url;}
    const manifest=JSON.parse(source(path(href('manifest'))));
    const icons=[{src:href('apple-touch-icon'),sizes:'180x180'},...manifest.icons];
    assert.deepEqual(manifest.icons.map((i:{sizes:string})=>i.sizes).sort(),['192x192','512x512']);
    for(const icon of icons) {
      const png=readFileSync(path(icon.src));
      assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
      assert.equal(png.readUInt32BE(16)+'x'+png.readUInt32BE(20),icon.sizes);
    }
  }
});

test('deploy returns to the settings section',()=>{
  const link=source('public/deploy.html').match(/<a href="([^"]+)">返回設定/ )![1];
  assert.equal(link,'/#connections');
  assert.match(source('public/app.html'),/id="connections"/);
});

test('paired owner can open the landing page and deployment when configured',async t=>{
  const {root}=workspace(t);
  for (const configured of [false,true]) {
    const h=await harness(t,configured ? {PM_DEPLOY_DIR:join(root,'deployment')} : {});
    const {headers}=await enroll(h);
    const home=await h.call('/','GET',undefined,headers);
    assert.equal(home.status,200);
    assert.ok((await home.text()).includes('/app.js'));
    const deploy=await h.call('/deploy','GET',undefined,headers);
    assert.equal(deploy.status,configured ? 200 : 404);
    if (configured) assert.ok((await deploy.text()).includes('/deploy.js'));
  }
});

test('bridge token instructions invoke the installed CLI in the Compose service',()=>{
  assert.ok(source('README.md').includes('`docker compose exec pimo pm agent create agent-host --actions agents.bridge`'));
  assert.ok(source('Dockerfile').includes('ln -s /app/src/cli.ts /usr/local/bin/pm'));
});
