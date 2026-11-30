import { certificate } from './fixtures/tls.ts';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { googleCalendar } from '../src/connectors/google-calendar.ts';
import { runConnector } from '../src/connectors/runner.ts';
import { owner } from '../src/core/agents.ts';
import { bibleCalendar } from '../src/core/bible-calendar.ts';
import { Gateway } from '../src/core/gateway.ts';
import { harness, enroll } from './fixtures/harness.ts';

const env = { PM_MODULES_DIR:resolve('modules'), PM_BIBLE_CALENDAR_ID:'reading@example.com', PM_APPROVAL_DELAY_MS:'0' };
const day = '2026-11-26';
const {publicKey,privateKey} = generateKeyPairSync('rsa',{modulusLength:2048});
const credential = JSON.stringify({client_email:'bible@example.com', private_key:privateKey.export({type:'pkcs8',format:'pem'}), token_uri:'https://unused.invalid'});
const token = 'secret-access-token';
function verifyAssertion(body: string) {
  const form = new URLSearchParams(body);
  assert.equal(form.get('grant_type'),'urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [header,claims,signature] = form.get('assertion')!.split('.');
  assert.equal(JSON.parse(Buffer.from(header,'base64url').toString()).alg,'RS256');
  const data = JSON.parse(Buffer.from(claims,'base64url').toString());
  assert.equal(data.iss,'bible@example.com');
  assert.equal(data.aud,'https://oauth2.googleapis.com/token');
  assert.equal(data.scope,'https://www.googleapis.com/auth/calendar.events');
  assert.ok(data.iat <= Date.now()/1000 && data.exp > Date.now()/1000 && data.exp-data.iat<=3600);
  assert.ok(verify('sha256',Buffer.from(header+'.'+claims),publicKey,Buffer.from(signature,'base64url')));
}

test('Bible outbox isolates local saves, retries uncertain results and only acknowledges the current revision', async t => {
  const h = await harness(t,env);
  const gateway = new Gateway(h.store,0);
  let tokens = 0, outage = 0, unauthorized = false, conflict = false;
  let remote: Record<string,any> | undefined;
  const calls: string[] = [];
  let intercept: (() => Promise<void>) | undefined;
  const calendar = bibleCalendar(h.store,gateway,env.PM_BIBLE_CALENDAR_ID,h.modules,async spec => {
    if (spec.url.endsWith('/token')) {
      assert.deepEqual(spec.hosts,['oauth2.googleapis.com']);
      verifyAssertion(spec.body!);
      tokens++;
      return {status:200,data:{access_token:token,expires_in:3600}};
    }
    assert.deepEqual(spec.hosts,['www.googleapis.com']);
    assert.equal(spec.headers.Authorization,'Bearer '+token);
    calls.push(spec.method);
    if (unauthorized) { unauthorized=false; return {status:401,data:null}; }
    if (outage) return {status:outage,data:null};
    if (spec.method==='GET') return {status:remote?200:404,data:remote};
    const event = JSON.parse(spec.body!);
    if (spec.method==='POST' && remote) return {status:409,data:null};
    if (spec.method==='PATCH') {
      assert.equal(spec.headers['If-Match'],remote?.etag);
      if (conflict) { conflict=false; return {status:412,data:null}; }
      if (remote?.extendedProperties.private.pmeverything) assert.equal(event.extendedProperties.private.pmeverything, null);
      if (event.extendedProperties.private.pmeverything === null) delete event.extendedProperties.private.pmeverything;
    }
    if (intercept) { const fn=intercept; intercept=undefined; await fn(); }
    remote = {...event,etag:'"etag"'};
    return {status:200,data:remote};
  });
  const save = (expectedRev:number, feeling:string) => h.gateway.submit(owner,'bible.save',
    {date:day,expectedRev,feeling,lesson:'',priority:'',ref:{book:'Gen',chapter:1,verse:1}});
  const row = () => h.store.db.prepare('SELECT * FROM m_bible_sync').get();
  assert.equal((await save(0,'本機')).state,'succeeded');
  assert.match(calendar.status(day).state,/尚未設定/);
  assert.equal(row(),undefined);
  h.store.vault.set('bible-google',credential);
  await save(1,'第一版');
  assert.equal(calendar.status(day).state,'需要授權');
  await calendar.tick();
  assert.equal(tokens,0);
  const approvalScope = calendar.status(day).grant!;
  const approval = await gateway.submit(owner,'system.grant.enable',approvalScope);
  gateway.approve(approval.id,approval.payloadHash,Date.now()+10000);
  await gateway.tick();
  intercept = async () => { assert.equal((await save(2,'最新版')).state,'succeeded'); };
  await Promise.all([calendar.tick(),calendar.tick()]);
  assert.equal(row()?.state,'pending');
  await calendar.tick();
  assert.deepEqual(calls,['POST','GET','PATCH']);
  assert.equal(tokens,1);
  assert.match(remote!.description,/最新版/);
  assert.match(remote!.summary,/創世記 1–4｜金句/);
  assert.equal(remote!.end.date,'2026-11-27');
  assert.equal(calendar.status(day).daily,'已同步');

  outage = 503;
  const clear = await h.gateway.submit(owner,'bible.clear',{date:day,expectedRev:3});
  assert.equal(clear.state,'succeeded');
  await calendar.tick();
  assert.equal(row()?.state,'pending');
  assert.ok(Number(row()?.next_at)>Date.now());
  const count = calls.length;
  await calendar.tick();
  assert.equal(calls.length,count);
  outage=429;
  h.store.db.exec('UPDATE m_bible_sync SET next_at=0');
  await calendar.tick();
  assert.equal(row()?.error,'rate_limited');
  assert.ok(Number(row()?.next_at)>Date.now());
  outage=0;
  h.store.db.exec('UPDATE m_bible_sync SET next_at=0');
  unauthorized=true;
  await calendar.tick();
  assert.equal(tokens,2);
  assert.equal(remote!.summary,'讀經 創世記 1–4');
  assert.equal(remote!.description,'讀經筆記已清除');
  await h.gateway.undo(clear.id);
  remote!.extendedProperties.private = {};
  await calendar.tick();
  assert.deepEqual(calls.slice(-2),['POST','GET']);
  assert.equal(row()?.error,'calendar_ownership');
  assert.equal(calendar.status(day).daily,'失敗');
  assert.equal(calls.at(-1),'GET');
  remote!.extendedProperties.private = {pmeverything:'bible'};
  h.store.vault.set('bible-google',credential.replace('unused.invalid','rotation.invalid'));
  calendar.retry();
  conflict=true;
  await calendar.tick();
  assert.equal(tokens,3);
  assert.equal(row()?.state,'pending');
  h.store.db.exec('UPDATE m_bible_sync SET next_at=0');
  await calendar.tick();
  assert.match(remote!.description,/最新版/);
  h.store.db.exec("UPDATE m_bible_sync SET state='sending'");
  calls.length=0;
  await calendar.tick();
  assert.deepEqual(calls,['GET']);
  assert.equal(row()?.state,'synced');
  const lastAction = String(row()?.action_id);
  const denied = await h.gateway.submit({kind:'agent',id:'agent:fixture',actions:['bible.clear']},'bible.clear',{date:day,expectedRev:5});
  assert.equal(denied.error,'forbidden');
  await save(5,'授權停用後等待');
  await gateway.submit(owner,'system.grant.disable',{id:approvalScope.id});
  calls.length=0;
  await calendar.tick();
  assert.deepEqual(calls,[]);
  assert.equal(calendar.status(day).state,'需要授權');
  const visible = JSON.stringify([calendar.status(day),gateway.get(owner,lastAction),h.store.audit.list(Number.MAX_SAFE_INTEGER)]);
  assert.doesNotMatch(visible,/secret-access-token|BEGIN PRIVATE KEY|最新版/);
});

test('Calendar token and event traverse the pinned HTTPS worker', async t => {
  const h = await harness(t,env);
  h.store.vault.set('bible-google',credential);
  const {cert,key}=certificate(h.root);
  const methods:string[]=[];
  let stored: Record<string,unknown> | undefined;
  let expired = false;
  const server=createServer({cert,key},async (req,res) => {
    methods.push(req.method + ' ' + req.url);
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    const body=Buffer.concat(chunks).toString();
    if (req.url==='/token') {
      verifyAssertion(body);
      res.end(JSON.stringify({access_token:token,expires_in:3600}));
    } else {
      assert.equal(req.headers.authorization,'Bearer '+token);
      if (req.method === 'POST') {
        assert.equal(JSON.parse(body).id,'bible20261126');
        if (stored) return void res.writeHead(409).end();
        stored = JSON.parse(body);
        res.writeHead(201).end('{}');
      } else if (req.method === 'GET') {
        if (!expired) {
          expired = true;
          res.writeHead(401).end();
        } else res.end(JSON.stringify({...stored,etag:'"original"'}));
      } else {
        assert.equal(req.method,'PATCH');
        assert.equal(req.headers['if-match'],'"original"');
        stored = JSON.parse(body);
        res.end('{}');
      }
    }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise<void>(done => server.close(() => done())));
  const addr=server.address();
  assert.ok(addr && typeof addr!=='string');
  const sync=googleCalendar(h.store.vault,env.PM_BIBLE_CALENDAR_ID,spec => runConnector({...spec,
    url:'https://127.0.0.1:'+addr.port+new URL(spec.url).pathname,hosts:['127.0.0.1'],test:{loopback:true,ca:cert}}));
  await sync({day,rev:1,summary:'讀經',description:'經文',cleared:0},false,() => {});
  await sync({day,rev:2,summary:'讀經',description:'第二版',cleared:0},false,() => {});
  const collection = '/calendar/v3/calendars/reading%40example.com/events';
  const event = collection + '/bible20261126';
  assert.deepEqual(methods,['POST /token','POST '+collection,'POST '+collection,'GET '+event,'POST /token','GET '+event,'PATCH '+event]);
  assert.equal(stored?.description,'第二版');
});

test('calendar row requests the server scope, shows daily status over a dirty draft and retries through the owner route', async t => {
  const h = await harness(t,env);
  const { headers } = await enroll(h);
  class Element {
    hidden = false;
    textContent = '';
    value = '';
    onclick?: () => Promise<void>;
    replaceChildren() {}
    querySelector() { return null; }
  }
  const elements = new Map<string,Element>();
  const $ = (id:string) => {
    if (!elements.has(id)) elements.set(id,new Element());
    return elements.get(id)!;
  };
  const source = readFileSync(resolve('public/bible.page.js'),'utf8').replace(/^import .*;$/gm,'').replace('export function setup','function setup');
  const setup = runInNewContext(source+'\nsetup',{navigator:{userAgent:''},window:{},taipeiDay:{format:()=>day}});
  const api = async (url:string,body?:unknown) => {
    const r = await h.call(url,body?'POST':'GET',body,headers);
    assert.equal(r.status,200);
    return r.json();
  };
  const page = setup({$,api,command:(run:()=>unknown)=>run()});
  const refresh = async () => {
    const data = await page.read();
    data.day.chapters=[]; // The verse picker is covered by the Bible module tests.
    page.render(data);
  };
  await refresh();
  assert.match($('bible-calendar-state').textContent,/尚未設定/);
  assert.ok($('bible-calendar-enable').hidden);
  h.store.vault.set('bible-google',credential);
  await refresh();
  assert.equal($('bible-calendar-enable').hidden,false);
  await $('bible-calendar-enable').onclick!();
  await $('bible-calendar-enable').onclick!();
  const approvals = h.gateway.listApprovals();
  assert.equal(approvals.length,1);
  assert.partialDeepStrictEqual(approvals[0].input,h.calendar.status(day).grant);
  h.gateway.approve(approvals[0].id,approvals[0].payloadHash,Date.now()+10000);
  await h.gateway.tick();
  await h.gateway.submit(owner,'bible.save',{date:day,expectedRev:0,feeling:'草稿',lesson:'',priority:''});
  await refresh();
  $('bible-feeling').value='還在寫';
  h.store.db.exec("UPDATE m_bible_sync SET state='failed',error='permission_missing'");
  await refresh();
  assert.equal($('bible-calendar-day').textContent,'失敗');
  assert.equal($('bible-feeling').value,'還在寫');
  assert.equal($('bible-calendar-retry').hidden,false);
  await $('bible-calendar-retry').onclick!();
  await refresh();
  assert.equal($('bible-calendar-state').textContent,'待同步 1 天');
  assert.equal($('bible-calendar-day').textContent,'待同步');
  assert.equal($('bible-calendar-retry').hidden,true);
});
