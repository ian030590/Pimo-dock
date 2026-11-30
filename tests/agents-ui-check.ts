import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { createAgent } from '../src/core/agents.ts';
import { enroll, harness, loadStepUp } from './fixtures/harness.ts';

const output = process.argv[2];
assert.ok(output, 'Usage: node tests/agents-ui-check.ts <screenshot-directory>');
const chrome = join(homedir(), 'Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');

async function until(description: string, ready: () => Promise<unknown>) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    if (await ready()) return;
    await delay(100);
  }
  assert.fail('Timed out waiting for ' + description);
}

test('owner manages agent chats on phone and desktop', async t => {
  assert.ok(existsSync(chrome), chrome);
  mkdirSync(output,{recursive:true});
  const h = await harness(t,{PM_MODULES_DIR:resolve('modules'),PM_PORT:'34868'});
  const { headers, device } = await enroll(h);
  await loadStepUp(h,device,headers);
  const root = '/api/agent-chat/chats';
  const token = createAgent(h.store,'agent-host',['agents.bridge']);
  async function bridge(path:string, body?:unknown) {
    const response = await h.call('/api/agent-bridge/'+path,body === undefined ? 'GET' : 'POST',body,{Authorization:'Bearer '+token});
    assert.equal(response.status,200,await response.clone().text());
    return response.json();
  }
  await bridge('commands?wait=0');
  const titles = {
    A:'整理本週的閱讀筆記', B:'調整書單的預設排序', C:'核對閱讀紀錄的匯出檔',
    D:'選擇月報內容', E:'整理已讀書目', F:'規劃筆記搜尋功能'
  };
  type Chat = keyof typeof titles;
  const ids = {} as Record<Chat,string>;
  const letters = Object.keys(titles) as Chat[];
  for (const key of letters) {
    const response = await h.call(root,'POST',{kind:key === 'C' ? 'codex' : 'claude',
      cwd:'~/reading-notes',mode:key === 'F' ? 'plan' : 'edits',text:titles[key]},headers);
    assert.equal(response.status,200,await response.clone().text());
    ids[key] = (await response.json()).id;
  }
  const emit = (key:Chat,...items:unknown[]) => bridge('events',{chat:ids[key],items});
  const prompt = (key:Chat,kind:string,data:unknown) => emit(key,{type:'prompt.open',prompt:{id:'prompt-'+key,kind,data}});
  const screen = Array.from({length:30},(_,i) => '閱讀筆記 / 校對條目 '+String(i+1).padStart(2,'0')).join('\n');
  await emit('A',
    {type:'message',role:'user',key:'user-1',text:titles.A},
    {type:'message',role:'assistant',key:'reply-1',text:[
      '這週有兩篇筆記。我會保留原本的摘要，在每篇下方補上閱讀日期。',
      '', '- 比對書名與日期', '- 將缺少日期的條目列在 `review.md`', '',
      '```text','週三  海岸散步','週五  城市的樹','```'].join('\n')},
    ...['列出筆記目錄','讀取本週書單','比對閱讀日期','整理待補條目','檢查摘要格式'].map((summary,i) => ({type:'tool',key:'tool-'+i,name:'Read',summary})),
    {type:'message',role:'assistant',key:'reply-2',text:'已整理兩篇筆記，日期都與書單相符。'},
    {type:'state',state:'idle'},{type:'screen',text:screen});
  await prompt('B','permission',{agent:'claude',tool:'Edit',canAlways:true,description:'讓最近讀完的書排在書單最上方。',
    input:{file_path:'~/reading-notes/catalog.ts',old_string:"const sortBy = 'title';\nconst order = 'asc';",
      new_string:"const sortBy = 'finishedAt';\nconst order = 'desc';"}});
  const filename = 'weekly-reading-catalog-'.repeat(10)+'november.csv';
  await prompt('C','permission',{agent:'codex',tool:'Bash',canAlways:false,description:'計算匯出檔的資料列數。',
    input:{command:'wc -l ~/reading-notes/exports/'+filename}});
  const questions = [
    {header:'內容',question:'哪些內容要放進月報？',multiSelect:true,options:[
      {label:'書摘',description:'保留本月選取的段落'},{label:'心得',description:'加入每週的閱讀感想'}]},
    {header:'排序',question:'要依什麼順序排列？',multiSelect:false,options:[
      {label:'閱讀日期',description:'從最早讀完的書開始'},{label:'書名',description:'按書名排序'}]}
  ];
  await prompt('D','question',{questions});
  await emit('E',{type:'state',state:'ended'});
  await prompt('F','plan',{plan:'先讓筆記可以依書名搜尋，再加入內文比對。\n\n1. 讀取現有索引\n2. 加入搜尋欄位\n3. 檢查空白及無結果的查詢'});
  const server = serve({fetch:h.app.fetch,hostname:'127.0.0.1',port:h.config.port});
  try {
    await once(server,'listening');
    const profile = join(h.root,'chrome');
    const browser = spawn(chrome,['--headless','--remote-debugging-port=0','--user-data-dir=' + profile,'about:blank'],{stdio:'ignore'});
    const stopped = once(browser,'exit');
    try {
      const active = join(profile,'DevToolsActivePort');
      await until('Chromium debugging port',async () => existsSync(active));
      const port = readFileSync(active,'utf8').split('\n')[0];
      const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json() as {type:string;webSocketDebuggerUrl:string}[];
      const ws = new WebSocket(pages.find(page => page.type === 'page')!.webSocketDebuggerUrl);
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
      const errors:string[] = [], failures:string[] = [];
      const posts = new Map<string,{path:string;body:string;status?:number}>();
      ws.addEventListener('message',event => {
        const {method,params} = JSON.parse(event.data);
        if (method === 'Runtime.exceptionThrown') {
          errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
        } else if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
          errors.push(params.args.map((arg:{description?:string;value?:unknown}) => arg.description ?? String(arg.value)).join(' '));
        } else if (method === 'Network.requestWillBeSent' && params.request.method === 'POST') {
          posts.set(params.requestId,{path:new URL(params.request.url).pathname,body:params.request.postData});
        } else if (method === 'Network.responseReceived') {
          const post = posts.get(params.requestId);
          if (post) post.status = params.response.status;
        }
      });
      await cdp('Runtime.enable');
      await cdp('Network.enable');
      const origin = h.config.origin, [name,value] = headers.Cookie.split('=');
      assert.ok((await cdp('Network.setCookie',{name,value,url:origin,httpOnly:true})).success);
      await cdp('Page.navigate',{url:origin+'/#agents'});
      // Keep collecting independent failures so one broken control cannot hide another.
      async function check(name:string,run:() => Promise<string|void>) {
        try {
          const detail = await run();
          console.log('CHECK '+name+' PASS '+(detail ?? 'verified'));
        } catch (error) {
          const detail = String(error).replace(/\s+/g,' ');
          failures.push(name);
          console.log('CHECK '+name+' FAIL '+detail);
        }
      }
      async function posted(path:string,expected:object) {
        const matching = () => [...posts.values()].find(post => post.path === path && post.status !== undefined);
        await until('POST '+path,async () => matching());
        const post = matching()!;
        assert.equal(post.status,200,path);
        assert.deepEqual(JSON.parse(post.body),expected);
      }
      const query = (selector:string) => 'document.querySelector('+JSON.stringify(selector)+')';
      const visible = (selector:string) => wait(query(selector)+'?.checkVisibility()');
      const byText = (label:string) => '[...document.querySelectorAll("#agents button")].find(b => b.checkVisibility() && b.textContent === '+JSON.stringify(label)+')';
      const press = (label:string) => evaluate(byText(label)+'.click()');
      async function escape() {
        for (const type of ['keyDown','keyUp']) await cdp('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
      }
      async function resize(width:number,height:number) {
        const mobile = width < 1024;
        await cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile});
        await cdp('Emulation.setTouchEmulationEnabled',{enabled:mobile});
      }
      async function open(key?:Chat) {
        await bridge('commands?wait=0');
        // A failed Escape check may leave a modal open for the next scenario.
        await evaluate("document.querySelectorAll('#agents dialog[open]').forEach(dialog => dialog.close())");
        await evaluate('location.hash='+JSON.stringify(key ? '#agents/'+ids[key] : '#agents'));
        if (key) {
          await wait(query('#agents-title')+'?.textContent === '+JSON.stringify(titles[key])+' && '+query('#agents-more')+'.checkVisibility() && !'+query('#agents-more')+'.disabled');
        } else {
          await visible('#agents-index');
          await wait("document.querySelectorAll('#agents-list button').length === 6 && !document.querySelector('#agents-new').disabled");
        }
      }
      async function terminal() {
        await open('A');
        await click('#agents-more');
        await press('終端畫面');
        await visible('#agents-menu .agent-screen');
        assert.equal(await evaluate(query('#agents-menu .agent-screen')+'.textContent'),screen);
      }
      async function screenshot(name:string) {
        await delay(300);
        const shot = await cdp('Page.captureScreenshot',{format:'png'});
        writeFileSync(join(output,name+'.png'),Buffer.from(shot.data,'base64'));
        return name+'.png';
      }
      await wait("document.body?.dataset.session === 'owner'");
      for (const [vp,width,height] of [['phone',375,812],['desktop',1280,900]] as const) {
        await resize(width,height);
        await check('list-'+vp,async () => { await open(); return screenshot('list-'+vp); });
        for (const key of ['A','B','C','D','F'] as const) {
          const name = 'chat-'+key+'-'+vp;
          await check(name,async () => {
            await open(key);
            if (key === 'B' || key === 'C') {
              const request = query('#agents-dock .agent-request');
              assert.ok(await evaluate(request+'.scrollWidth <= '+request+'.clientWidth'),'request must fit horizontally');
              assert.equal(await evaluate(query('#agents-dock h3')+'.textContent'),key === 'B' ? 'Claude Code 想修改檔案' : 'Codex 想執行指令');
            }
            return screenshot(name);
          });
        }
        await check('new-chat-'+vp,async () => {
          await open();
          await click('#agents-new');
          await visible('#agents-create[open]');
          assert.ok(await evaluate("[...document.querySelectorAll('#agents-form [aria-label=附加圖片]')].some(b => b.offsetWidth >= 44 && b.offsetHeight >= 44)"));
          assert.equal(await evaluate(query('#agents-form [name=cwd]')+'.value'),'~/reading-notes');
          return screenshot('new-chat-'+vp);
        });
        await check('new-chat-escape-'+vp,async () => {
          await visible('#agents-create[open]');
          await escape();
          await wait('!'+query('#agents-create')+'.open');
        });
        await check('terminal-'+vp,async () => { await terminal(); return screenshot('terminal-'+vp); });
      }
      for (const [width,height] of [[320,568],[375,812]]) {
        await resize(width,height);
        for (const key of [undefined,...letters]) {
          await check('overflow-'+(key ?? 'list')+'-'+width,async () => {
            await open(key);
            const layout = await evaluate('({page:document.documentElement.scrollWidth,viewport:innerWidth,device:screen.width})');
            assert.equal(layout.device,width);
            assert.equal(layout.viewport,width,'viewport expanded beyond the emulated device');
            assert.ok(layout.page <= layout.viewport,JSON.stringify(layout));
            return JSON.stringify(layout);
          });
        }
      }
      await check('cwd-validation',async () => {
        await open();
        await click('#agents-new');
        const field = query('#agents-form [name=cwd]');
        for (const [path,valid] of [['notes',false],['~other',false],['~',true],['~/notes',true],['/tmp/notes',true]] as const) {
          await evaluate(field+'.value='+JSON.stringify(path)+';'+field+'.dispatchEvent(new Event("input"))');
          assert.equal(await evaluate(field+'.checkValidity()'),valid);
          assert.equal(await evaluate(query('#agents-cwd-error')+'.checkVisibility()'),!valid);
        }
        await escape();
      });
      await check('more-escape',async () => {
        await open('A');
        await click('#agents-more');
        await visible('#agents-menu[open]');
        await escape();
        await wait('!'+query('#agents-menu')+'.open');
      });
      await check('permission-denial-reason',async () => {
        await open('C');
        const field = '#agents-dock textarea[aria-label="拒絕並說明…"]';
        assert.ok(!await evaluate(query(field)+'?.checkVisibility()'));
        await press('拒絕並說明…');
        await visible(field);
      });
      await check('permission-allow',async () => {
        await open('B');
        await press('允許');
        await posted('/api/agent-chat/prompts/prompt-B/answer',{answer:{decision:'allow'}});
        const response = await h.call(root+'/'+ids.B,'GET',undefined,headers);
        assert.equal(response.status,200);
        assert.equal((await response.json()).prompts.find((p:{id:string}) => p.id === 'prompt-B')?.state,'answering');
        await wait(query('#agents-dock')+'.textContent.includes("已送出，等待 Agent…")');
        await visible('#agents-dock .agent-reply:disabled');
      });
      await check('permission-closed-composer',async () => {
        await open('B');
        await emit('B',{type:'prompt.closed',id:'prompt-B',reason:'answered'});
        await visible('#agents-dock .agent-compose textarea:enabled');
        assert.ok(await evaluate("[...document.querySelectorAll('#agents-dock [aria-label=附加圖片]')].some(b => b.offsetWidth >= 44 && b.offsetHeight >= 44)"));
        assert.ok(!await evaluate(query('#agents-dock .agent-reply')));
      });
      await check('question-answers',async () => {
        await open('D');
        const submit = byText('送出回答');
        assert.ok(!await evaluate(submit),'submit hidden on first page');
        const choices = '[...document.querySelectorAll("#agents-dock input[type=checkbox]")].filter(el => el.checkVisibility())';
        await evaluate(choices+'[0].click()');
        await evaluate(choices+'[1].click()');
        const other = query('.agent-other');
        assert.ok(!await evaluate(other+'.checkVisibility()'));
        await evaluate(choices+'[2].click()');
        assert.ok(await evaluate(other+'.checkVisibility() && document.activeElement === '+other));
        await evaluate(choices+'[2].click()');
        assert.ok(!await evaluate(other+'.checkVisibility()'));
        await press('下一題');
        assert.ok(await evaluate(submit+'.disabled'),'second question still unanswered');
        await click('#agents-dock input[type=radio]');
        assert.equal(await evaluate(submit+'.disabled'),false);
        await press('送出回答');
        await posted('/api/agent-chat/prompts/prompt-D/answer',{answer:{answers:{
          [questions[0].question]:'書摘, 心得',[questions[1].question]:'閱讀日期'
        }}});
      });
      await check('plan-revise',async () => {
        await open('F');
        const field = '#agents-dock textarea[aria-label="要修改…"]';
        assert.ok(!await evaluate(query(field)+'?.checkVisibility()'));
        await press('要修改…');
        await visible(field);
      });
      await check('terminal-enter',async () => {
        await terminal();
        await press('Enter');
        await posted(root+'/'+ids.A+'/keys',{keys:['Enter']});
      });
      await check('composer-send',async () => {
        await open('A');
        const text = '請把日期加在書名旁。';
        await evaluate(query('#agents-dock .agent-compose textarea')+'.value='+JSON.stringify(text));
        await evaluate(query('#agents-dock .agent-compose textarea')+'.dispatchEvent(new Event("input"))');
        await click('#agents-dock .agent-compose [aria-label="送出"]');
        await wait(query('#agents-stream .pending')+'?.textContent === '+JSON.stringify(text));
        await posted(root+'/'+ids.A+'/messages',{text});
      });
      await check('console-errors',async () => {
        assert.equal(errors.length,0,errors.join(' | '));
        return '0 console errors or uncaught exceptions';
      });
      ws.close();
      assert.deepEqual(failures,[],'Failed checks: '+failures.join(', '));
    } finally {
      browser.kill();
      await stopped;
    }
  } finally {
    if (server.listening) await new Promise<void>(done => server.close(() => done()));
  }
});
