import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { owner, createAgent } from '../src/core/agents.ts';
import { enroll, harness } from './fixtures/harness.ts';

const output = process.argv[2];
assert.ok(output, 'Usage: node tests/research-ui-check.ts <screenshot-directory>');
const chrome = join(homedir(), 'Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');

async function until(description: string, ready: () => Promise<unknown>) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    if (await ready()) return;
    await delay(100);
  }
  assert.fail('Timed out waiting for ' + description);
}

test('research literature, drafts, citations and notes on phone and desktop', async t=>{
  assert.ok(existsSync(chrome),chrome);
  mkdirSync(output,{recursive:true});
  const h=await harness(t,{PM_MODULES_DIR:resolve('modules'),PM_PORT:'34869'});
  const {headers}=await enroll(h);
  const token=createAgent(h.store,'research-bridge',['agents.bridge']);
  const injection='<img src=x onerror=alert(1)>',quote='研究團隊採用重複測量來評估信度。';
  const papers=['測量與信度','重複測量分析','量表效度'].map((title,i)=>({
    title,key:'BOOK000'+i,creators:['陳研究員'],year:'2025',DOI:'10.1234/test'+i
  }));
  for(const paper of papers) {
    const item={...paper,version:1,itemType:'book',abstractNote:quote,publicationTitle:'',tags:[],collections:[],
      date:'2025',url:'',dateModified:'',parentItem:'',linkMode:'',contentType:'',filename:''};
    h.store.db.prepare('INSERT INTO m_literature_items VALUES (?,?,?)').run(item.key,1,JSON.stringify(item));
  }
  await h.rag.index.refresh([]);
  const topics=new Map<number,string>();
  for(const width of [320,390,1280]) {
    const {id,updated}=(await h.gateway.submit(owner,'research.topic.create',{title:'量表研究 '+width,question:'如何評估信度？'})).result as {id:string,updated:number};
    const receipt=await h.gateway.submit(owner,'research.literature.add',{id,updated,papers:[papers[0]]});
    assert.equal(receipt.state,'succeeded');topics.set(width,id);
  }
  const bridge=async(path:string,body?:unknown)=>{
    const res=await fetch(h.config.origin+'/api/agent-bridge/rag'+path,{method:body?'POST':'GET',
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
    assert.equal(res.status,200,await res.clone().text());return res.json();
  };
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
      const errors:string[]=[],detailGets:string[]=[];
      ws.addEventListener('message',event=>{
        const {method,params}=JSON.parse(event.data);
        if(method==='Network.requestWillBeSent' && params.request.method==='GET') {
          const path=new URL(params.request.url).pathname;
          if(/^\/api\/research-rag\/jobs\/[^/]+$/.test(path)) detailGets.push(path);
        }
        if(method==='Runtime.exceptionThrown') errors.push(params.exceptionDetails.text);
        if(method==='Page.javascriptDialogOpening') {
          errors.push(params.message);void cdp('Page.handleJavaScriptDialog',{accept:false});
        }
      });
      await cdp('Page.enable');await cdp('Runtime.enable');await cdp('Network.enable');
      const [name,value]=headers.Cookie.split('=');
      assert.ok((await cdp('Network.setCookie',{name,value,url:h.config.origin,httpOnly:true})).success);
      const q=(selector:string)=>'document.querySelector('+JSON.stringify(selector)+')';
      const ready=async(selector:string)=>{
        await wait(q(selector)+'?.checkVisibility() && !'+q(selector)+'.disabled && !document.querySelector("#logout").disabled');
      };
      async function press(selector:string) {await ready(selector);await click(selector);}
      async function checkHeadings() {
        const levels:number[]=await evaluate("[...document.querySelectorAll('#research :is(h1,h2,h3,h4,h5,h6)')].filter(h=>h.checkVisibility()).map(h=>Number(h.tagName.slice(1)))");
        assert.equal(levels[0],1);
        assert.ok(levels.every((n,i)=>!i || n<=levels[i-1]+1),JSON.stringify(levels));
      }
      async function shot(name:string) {
        const png=await cdp('Page.captureScreenshot',{format:'png'});
        writeFileSync(join(output,name+'.png'),Buffer.from(png.data,'base64'));
      }
      for(const [width,id] of topics) {
        await cdp('Emulation.setDeviceMetricsOverride',{width,height:width===1280?900:812,deviceScaleFactor:1,mobile:width<1024});
        await cdp('Page.navigate',{url:'about:blank'});
        await wait("document.URL==='about:blank'");
        await bridge('?wait=0');
        await cdp('Page.navigate',{url:h.config.origin+'/#research'});
        const selectTopic='[...document.querySelectorAll("#research-list button")].find(b=>b.firstChild.textContent==='+JSON.stringify('量表研究 '+width)+')';
        await wait(selectTopic+'?.checkVisibility()');await evaluate(selectTopic+'.click()');
        await press('#research-add-paper');
        await ready('#research-picker[open] input[type=search]');
        assert.equal(await evaluate("document.querySelectorAll('#research-choices input').length"),2);
        await evaluate("const searchBox=document.querySelector('#research-paper-search');searchBox.value='重複';searchBox.dispatchEvent(new Event('input'))");
        await press('#research-choices input');
        await evaluate("searchBox.value='效度';searchBox.dispatchEvent(new Event('input'))");
        await press('#research-choices input');await shot('picker-'+width);
        await press('#research-add-selected');
        await wait("document.querySelectorAll('#research-papers article').length===3");
        const topic=await h.gateway.read('research.detail',{id});
        assert.deepEqual(topic.literature.map((p:{DOI:string})=>p.DOI),papers.map(p=>p.DOI));
        await evaluate("document.querySelector('#research-analysis-form [name=kind]').value='gaps';document.querySelector('#research-analysis-form [name=kind]').dispatchEvent(new Event('change'))");
        await press('#research-start');
        await wait("document.querySelector('#research-jobs article')?.textContent.includes('排隊中')");
        assert.ok(!await evaluate(q('#research-jobs')+".textContent.includes('涵蓋')"));
        const exp=await bridge('?wait=0');assert.equal(exp.stage,'expand');
        const prompt=q('#research-analysis-form textarea');
        await evaluate(prompt+".focus();"+prompt+".value='尚未送出的問題';"+prompt+".dispatchEvent(new Event('input'))");
        await wait("document.querySelector('#research-jobs article').textContent.includes('正在擴展查詢')");
        assert.ok(await evaluate('document.activeElement==='+prompt+" && "+prompt+".value==='尚未送出的問題'"));
        await bridge('/'+exp.id,{lease:exp.lease,ok:true,output:{terms:['信度']}});
        await wait(q('#research-jobs')+".textContent.includes('等待撰寫')");
        const ans=await bridge('?wait=0');assert.equal(ans.stage,'answer');
        await bridge('/'+ans.id,{lease:ans.lease,ok:true,output:{title:'量表分析',sections:[{heading:'證據',
          items:[{text:injection,basis:'literature',citations:[{passage:1,quote}]},{text:'擴大取樣',basis:'inference',citations:[]}]}]}});
        const path='/api/research-rag/jobs/'+ans.id;
        await ready('#research-jobs summary');
        assert.equal(detailGets.filter(url=>url===path).length,0);
        await press('#research-jobs summary');
        await wait(q('#research-jobs')+'.textContent.includes('+JSON.stringify(injection)+')');
        assert.equal(await evaluate(q('#research-jobs img')),null);
        assert.ok(await evaluate(q('#research-jobs')+".textContent.includes('涵蓋 3／3 篇')"));
        assert.ok(await evaluate(q('#research-jobs')+".textContent.includes('研究缺口只反映你的文獻庫，不等於整個領域沒有人做過。')"));
        await checkHeadings();
        assert.ok(await evaluate(q('#research-jobs details h4')+"?.textContent==='量表分析' && "+q('#research-jobs details h5')+"?.textContent==='證據'"));
        await press('#research-jobs summary');await press('#research-jobs summary');
        assert.equal(detailGets.filter(url=>url===path).length,1);
        const cite='#research-jobs [aria-haspopup=dialog]';await press(cite);
        await wait(q('#research-citation')+".open && "+q('#research-cite-body')+".textContent.includes('原句已核對')");
        assert.ok(await evaluate(q('#research-citation')+'.scrollWidth<='+q('#research-citation')+'.clientWidth'));
        await shot('citation-'+width);await press('#research-cite-close');
        await wait('document.activeElement==='+q(cite));
        await evaluate(q('#research-jobs details')+'.scrollIntoView()');
        await shot('draft-'+width);
        const save='#research-jobs details > button';
        await press(save);await wait(q(save)+'.disabled && '+q('#research-notes summary')+'!==null');
        await press('#research-undo');await wait('!'+q(save)+'.disabled && !'+q('#research-notes summary'));
        await press(save);await press('#research-notes summary');
        await checkHeadings();
        assert.ok(await evaluate(q('#research-notes details h4')+"?.textContent==='證據'"));
        await press('#research-notes .research-tools button:not([aria-haspopup])');
        await ready('#research-dialog[open] textarea');await shot('edit-'+width);
        await evaluate(q('#research-dialog textarea')+".value='已修訂的發現'");
        await press('#research-form .primary');
        await wait(q('#research-notes')+".textContent.includes('已修訂的發現')");
        const bounds=await evaluate(`[...document.querySelectorAll('#research-rag button,#research-rag select,#research-rag summary')].filter(e=>e.checkVisibility()).map(e=>({label:e.textContent,height:e.getBoundingClientRect().height,width:e.getBoundingClientRect().width}))`);
        assert.deepEqual(bounds.filter((b:{width:number;height:number})=>b.height<44 || b.width<44),[]);
        assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth && innerWidth==='+width));
        await evaluate("document.querySelector('#research-analysis').scrollIntoView()");
        await shot('analysis-'+width);
        const del='#research-notes details > .research-tools button:last-child';
        await press(del);await wait('!'+q('#research-notes summary'));
        await press('#research-undo');await wait(q('#research-notes summary')+'!==null');
      }
      assert.deepEqual(errors,[]);ws.close();
    } finally {browser.kill();await stopped;}
  } finally {if(server.listening) await new Promise<void>(done=>server.close(()=>done()));}
});
