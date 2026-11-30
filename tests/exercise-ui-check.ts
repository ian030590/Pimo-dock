import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { owner } from '../src/core/agents.ts';
import { enroll, harness } from './fixtures/harness.ts';

const output = process.argv[2];
assert.ok(output, 'Usage: node tests/exercise-ui-check.ts <screenshot-directory>');
const chrome = join(homedir(), 'Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');

async function until(description: string, ready: () => Promise<unknown>) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    if (await ready()) return;
    await delay(100);
  }
  assert.fail('Timed out waiting for ' + description);
}

test('exercise screens on phone and desktop', async t => {
  let browser: ReturnType<typeof spawn> | undefined;
  // An unreferenced deadline also catches handles left alive after the test has returned.
  setTimeout(() => {
    browser?.kill('SIGKILL');
    console.error('Exercise UI check exceeded 120 seconds, including teardown.');
    process.exit(1);
  },120_000).unref();
  assert.ok(existsSync(chrome), chrome);
  mkdirSync(output,{recursive:true});
  const h = await harness(t,{PM_EXERCISE_ORIGIN:'https://exercise.example.com',PM_MODULES_DIR:resolve('modules'),PM_PORT:'34867',PM_APPROVAL_DELAY_MS:'0'});
  h.store.vault.set('exercise','ec_fixture');
  const approval=await h.gateway.submit(owner,'system.grant.enable',h.exercise.grant);
  h.gateway.approve(approval.id,approval.payloadHash,Date.now()+60000);
  await h.gateway.tick();
  assert.ok(h.exercise.enabled());
  const today=Number(new Intl.DateTimeFormat('en-US',{day:'numeric',timeZone:'Asia/Taipei'}).format(new Date()));
  const fullDay=today===2?4:2, emptyDay=today===3?4:3;
  let empty=false;
  const items=[
    {exerciseId:'squat',exerciseName:'深蹲',completed:false,reminderEnabled:true,reminderTime:'18:00'},
    {exerciseId:'stretch',exerciseName:'伸展',completed:true,reminderEnabled:false,reminderTime:null}
  ];
  h.exercise.transport.send=async spec=>{
    const path=new URL(spec.url).pathname;
    if(path.endsWith('/exercises'))return items.map(x=>({id:x.exerciseId,name:x.exerciseName,description:'',trackReps:x.exerciseId==='squat'}));
    if(path.includes('/plans/'))return {items:empty?[]:items,lastReminderTime:'18:00'};
    if(spec.method==='POST' && path.startsWith('/api/workouts/'))return {id:path.split('/').pop(),talkStatus:'sent'};
    const month=path.split('/').pop()!;
    const last=new Date(month+'-01T00:00:00Z');last.setUTCMonth(last.getUTCMonth()+1,0);
    return {month,days:Array.from({length:last.getUTCDate()},(_,i)=>{
      const day=i+1, completed=day===fullDay?2:day===1 || day===today?1:0;
      return {date:month+'-'+String(day).padStart(2,'0'),planned:2,completed,percentage:completed*50,planItems:items,workouts:[]};
    })};
  };
  const { headers } = await enroll(h);
  const server = serve({fetch:h.app.fetch,hostname:'127.0.0.1',port:h.config.port});
  try {
    await once(server,'listening');
    const profile = join(h.root,'chrome');
    browser = spawn(chrome,['--headless','--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--remote-debugging-port=0','--user-data-dir=' + profile,'about:blank'],{stdio:'ignore'});
    let socket: WebSocket | undefined;
    try {
      await once(browser,'spawn');
      const active = join(profile,'DevToolsActivePort');
      await until('Chromium debugging port',async () => existsSync(active));
      const port = readFileSync(active,'utf8').split('\n')[0];
      const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json() as {type:string;webSocketDebuggerUrl:string}[];
      const ws = new WebSocket(pages.find(page => page.type === 'page')!.webSocketDebuggerUrl);
      socket = ws;
      await once(ws,'open');
      let sequence = 0;
      async function cdp(method: string, params: object = {}) {
        const id = ++sequence;
        const reply = new Promise<Record<string,any>>((accept,reject) => {
          const timer = setTimeout(() => reject(Error('CDP timeout: ' + method)),10000);
          function receive(event: MessageEvent) {
            const data = JSON.parse(event.data);
            if (data.id !== id) return;
            clearTimeout(timer);
            ws.removeEventListener('message',receive);
            if (data.error) reject(Error(data.error.message));
            else accept(data.result);
          }
          ws.addEventListener('message',receive);
        });
        ws.send(JSON.stringify({id,method,params}));
        return reply;
      }
      async function evaluate(expression: string) {
        const res = await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture:true});
        assert.equal(res.exceptionDetails,undefined,res.exceptionDetails?.exception?.description);
        return res.result.value;
      }
      const click = (selector: string) => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
      const wait = (expression: string) => until(expression,() => evaluate(expression));
      const resize = (width: number, height: number) => cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
      const origin = h.config.origin, [name,value] = headers.Cookie.split('=');
      await cdp('Network.setCookie',{name,value,url:origin,httpOnly:true});
      async function screenshot(name: string) {
        await delay(300);
        assert.ok(await evaluate("document.querySelector('main').scrollWidth <= document.querySelector('main').clientWidth && document.documentElement.scrollWidth <= innerWidth"),name + ' overflows');
        const shot = await cdp('Page.captureScreenshot',{format:'png'});
        writeFileSync(join(output,name + '.png'),Buffer.from(shot.data,'base64'));
      }
      const press=(label:string)=>evaluate("Array.from(document.querySelectorAll('#exercise button')).find(b=>b.textContent==="+JSON.stringify(label)+" && b.checkVisibility()).click()");
      for(const [width,height] of [[390,844],[1280,900]]){
        empty=false;
        await resize(width,height);
        await cdp('Page.navigate',{url:origin+'/#exercise'});
        await wait("document.querySelector('.ex-calendar [aria-current=date]')?.checkVisibility()");
        assert.equal(await evaluate("document.querySelector('#exercise-work .ex-row')===null"),true);
        await click('.ex-calendar [aria-current=date]');
        await wait("document.querySelector('.ex-row button')?.checkVisibility()");
        assert.ok(await evaluate("document.querySelector('.ex-row .primary').textContent==='開始' && document.querySelector('#exercise-fields').textContent.includes('再做一次') && document.querySelector('#exercise-fields').textContent.includes('18:00 提醒')"));
        await screenshot('today-'+width);
        await click('#exercise-close');
        await evaluate("document.querySelector('#exercise-new').focus()");
        await evaluate("document.querySelector('#exercise-new[aria-label=規劃運動]').click()");
        await wait("document.querySelector('.ex-week')?.checkVisibility()");
        if(width===390)assert.ok(await evaluate("(()=>{const r=document.querySelector('#exercise-sheet').getBoundingClientRect();return r.x===0 && r.y===0 && Math.abs(r.width-innerWidth)<1 && Math.abs(r.height-innerHeight)<1})()"));
        await screenshot('planning-'+width);
        for (const type of ['keyDown','keyUp']) await cdp('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
        await wait("!document.querySelector('#exercise-sheet').open && document.activeElement.id==='exercise-new'");
        await evaluate("document.querySelector('.ex-calendar').scrollIntoView()");
        await wait("document.querySelector('.month-grid .month-chip')?.textContent==='1/2' && document.querySelectorAll('.month-grid button').length===42");
        await screenshot('calendar-'+width);
        for(const [day,completed] of [[emptyDay,0],[1,1],[fullDay,2]]){
          await evaluate(`document.querySelectorAll('.ex-calendar button:not(.month-outside)')[${day-1}].click()`);
          await wait(`document.querySelector('.ex-day-summary')?.textContent.includes('完成 ${completed}/2')`);
          const geometry=await evaluate(`(()=>{
            const stamp=document.querySelector('.ex-day-summary .ex-stamp');
            const inner=stamp.querySelectorAll('circle[fill="none"]')[1];
            const matrix=stamp.getScreenCTM(), scale=Math.hypot(matrix.c,matrix.d);
            const ids=Array.from(document.querySelectorAll('[id]'),el=>el.id);
            return {size:stamp.clientWidth,diameter:2*inner.r.baseVal.value*scale,
              height:(stamp.querySelector('.ex-ink')?.getBBox().height ?? 0)*scale,
              duplicateIds:ids.filter((id,i)=>ids.indexOf(id)!==i)};
          })()`);
          assert.deepEqual(geometry.duplicateIds,[]);
          assert.equal(geometry.size,72);
          assert.ok(Math.abs(geometry.height-geometry.diameter*completed/2)<=2,
            `day ${day}: ink height ${geometry.height}px, diameter ${geometry.diameter}px`);
          if(completed===1)await screenshot('day-detail-'+width);
          await click('#exercise-close');
        }
        if(width===390){
          await click('.ex-calendar [aria-current=date]');
          await press('開始');
        }else{
          await evaluate("location.hash='#today'");
          await wait("document.querySelectorAll('#todo-exercise a').length===2 && document.querySelector('#todo-empty').hidden");
          await evaluate("document.querySelector('#todo-exercise').closest('section').scrollIntoView()");
          await screenshot('home-todo-'+width);
          await click('#todo-exercise a');
        }
        await wait("document.querySelector('#exercise video')?.videoWidth>0");
        await evaluate("document.querySelector('.ex-workout').scrollIntoView()");
        await delay(1500);
        assert.notEqual(await evaluate("document.querySelector('.ex-workout output').textContent"),'00:00');
        await screenshot('workout-running-'+width);
        await press('結束運動');
        await wait("document.querySelector('.ex-success')?.textContent.includes('已上傳並分享到群組')");
        await screenshot('workout-success-'+width);
        empty=true;
        await press('返回運動');
        await wait("document.querySelector('.ex-calendar [aria-current=date]')?.checkVisibility()");
        await click('.ex-calendar [aria-current=date]');
        await wait("document.querySelector('#exercise-fields').textContent.includes('這天沒有規劃或打卡。')");
        await screenshot('today-empty-'+width);
        await cdp('Page.navigate',{url:'about:blank'});
      }
    } finally {
      socket?.close();
      if (browser.exitCode === null && browser.signalCode === null && browser.pid !== undefined) {
        const child = browser;
        const stopped = once(child,'exit');
        const force = setTimeout(() => child.kill('SIGKILL'),3000);
        try {
          child.kill('SIGTERM');
          await stopped;
        } finally {
          clearTimeout(force);
        }
      }
    }
  } finally {
    if (server.listening) await new Promise<void>((resolve,reject) => {
      server.close(error => error ? reject(error) : resolve());
      if ('closeAllConnections' in server) server.closeAllConnections();
    });
  }
});
