import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { reminderGrant } from '../src/core/push.ts';
import { enroll, harness } from './fixtures/harness.ts';

const output = process.argv[2];
assert.ok(output, 'Usage: node tests/bible-ui-check.ts <screenshot-directory>');
const chrome = join(homedir(), 'Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');

async function until(description: string, ready: () => Promise<unknown>) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    if (await ready()) return;
    await delay(100);
  }
  assert.fail('Timed out waiting for ' + description);
}

test('owner reads and annotates scripture on phone and desktop', async t => {
  assert.ok(existsSync(chrome), chrome);
  mkdirSync(output,{recursive:true});
  const h = await harness(t,{PM_MODULES_DIR:resolve('modules'),PM_PORT:'34867'});
  const { headers } = await enroll(h);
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
      const date = (value: string) => evaluate(`document.querySelector('#bible-date').value='${value}'; document.querySelector('#bible-date').dispatchEvent(new Event('change'))`);
      const resize = (width: number, height: number) => cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
      const origin = h.config.origin, [name,value] = headers.Cookie.split('=');
      await cdp('Network.setCookie',{name,value,url:origin,httpOnly:true});
      await cdp('Browser.grantPermissions',{origin,permissions:['clipboardReadWrite','clipboardSanitizedWrite']});
      const response = await h.call('/api/actions','POST',{name:'system.grant.enable',input:reminderGrant},headers);
      assert.equal(response.status,200);
      const pending = await response.json();
      assert.equal(pending.state,'pending');
      await resize(390,844);
      await cdp('Page.navigate',{url:origin + '/#today'});
      await wait("document.body.dataset.session === 'owner'");
      const bell = '.phone-shell .approval-bell';
      assert.ok(await evaluate(`document.querySelector('${bell} .approval-badge').checkVisibility()`));
      assert.equal(await evaluate(`document.querySelector('${bell} .approval-badge').textContent`),'1');
      assert.match(await evaluate(`document.querySelector('${bell}').getAttribute('aria-label')`),/1/);
      await screenshot('bell-390');
      await click(bell);
      const row = '#approval-list li[data-id="' + pending.id + '"]';
      await wait(`location.hash === '#approvals' && document.querySelector('${row}')?.checkVisibility()`);
      for (const decision of ['approve','reject']) {
        assert.ok(await evaluate(`document.querySelector('${row} [data-decision="${decision}"]').checkVisibility()`));
      }
      await screenshot('approvals-390');
      await evaluate("location.hash='#bible'");
      await wait("document.querySelector('#bible-date')?.value");
      await date('2026-11-26');
      await wait("document.querySelector('#bible-chapters h3')?.textContent === '創世記 1'");
      const verse = '#bible-chapters .verse';
      await evaluate("document.querySelector('#bible-feeling').value='保留草稿'");
      await click(verse);
      await click('#bible-colors [data-color=yellow]');
      await wait("document.querySelector('.verse').dataset.color === 'yellow'");
      await click(verse);
      await cdp('Page.bringToFront');
      await cdp('Emulation.setFocusEmulationEnabled',{enabled:true});
      await click('#bible-copy');
      await wait("document.querySelector('#bible-copy-state').textContent === '已複製經文'");
      assert.match(await evaluate('navigator.clipboard.readText()'),/創世記 1:1 和合本$/);
      await click('#bible-note');
      await evaluate("document.querySelector('#bible-note-text').value='經文備註';document.querySelector('#bible-annotation').requestSubmit()");
      await wait("!document.querySelector('.verse-note').hidden");
      await click('.verse-note');
      assert.equal(await evaluate("document.querySelector('#bible-note-text').value"),'經文備註');
      await click('#bible-cancel');
      await click('#bible-star');
      assert.match(await evaluate("document.querySelector('#bible-quote').textContent"),/創世記 1:1/);
      assert.equal(await evaluate("document.querySelector('#bible-feeling').value"),'保留草稿');
      await evaluate("window.verseBeforeSave=document.querySelector('.verse');document.querySelector('#bible-editor').requestSubmit()");
      await wait("document.querySelector('#bible-feedback span').textContent === '已儲存筆記。' && !document.querySelector('#bible-editor').inert");
      await wait("document.querySelector('.verse.golden') !== window.verseBeforeSave && document.querySelector('.verse.golden') !== null");
      await date('2026-11-27');
      await wait("document.querySelector('#bible-chapters h3').textContent === '創世記 5'");
      await click('#bible-prev');
      await wait("document.querySelector('.verse.golden')?.dataset.color === 'yellow'");
      async function screenshot(name: string) {
        await delay(300);
        assert.ok(await evaluate("document.querySelector('main').scrollWidth <= document.querySelector('main').clientWidth && document.documentElement.scrollWidth <= innerWidth"),name + ' overflows');
        const shot = await cdp('Page.captureScreenshot',{format:'png'});
        writeFileSync(join(output,name + '.png'),Buffer.from(shot.data,'base64'));
      }
      for (const [width,height] of [[320,568],[390,844],[430,932],[1280,900]]) {
        await resize(width,height);
        await evaluate("document.querySelector('main').scrollTop=0");
        await screenshot('reader-' + width + 'x' + height);
        if (width < 1024) {
          assert.ok(await evaluate(`(() => {
            const back=document.querySelector('.reader-header [aria-label="返回生活"]').getBoundingClientRect();
            const header=document.querySelector('.reader-header').getBoundingClientRect();
            const gap=document.querySelector('#bible-chapters h3').getBoundingClientRect().top-header.bottom;
            return Math.abs(gap-16) <= 1 && back.width >= 44 && back.height >= 44 && document.querySelector('.reader-header').offsetHeight <= 48;
          })()`));
          for (const selector of ['#bible-chapters .verse','#bible-editor .primary']) {
            assert.ok(await evaluate(`(() => {
              const el=Array.from(document.querySelectorAll('${selector}')).at(-1), main=document.querySelector('main');
              main.scrollTop=main.scrollHeight;
              el.scrollIntoView({block:'end'});
              const box=el.getBoundingClientRect();
              return box.bottom <= document.querySelector('#bottom-nav').getBoundingClientRect().top &&
                box.bottom <= main.getBoundingClientRect().bottom + 1 && box.top >= main.getBoundingClientRect().top;
            })()`),selector + ' obscured at ' + width);
          }
        }
        if (width === 390) {
          await evaluate("document.querySelector('main').scrollTop=0");
          await click(verse);
          await screenshot('verse-sheet-390');
          await click('#bible-close');
          await click('#bible-more');
          await click('#bible-larger');
          assert.equal(await evaluate("getComputedStyle(document.querySelector('.scripture')).fontSize"),'20px');
          await click('#bible-leading-24');
          assert.equal(await evaluate("getComputedStyle(document.querySelector('.scripture')).lineHeight"),'48px');
          await click('#bible-leading-20');
          await screenshot('more-sheet-390');
          assert.ok(await evaluate(`(() => {
            const sheet=document.querySelector('#bible-settings');
            sheet.scrollTop=sheet.scrollHeight;
            const close=document.querySelector('#bible-settings-close').getBoundingClientRect();
            const visible=document.elementFromPoint(close.x+close.width/2,close.y+close.height/2)?.closest('#bible-settings-close');
            sheet.scrollTop=0;
            return Boolean(visible);
          })()`));
          await click('#bible-smaller');
          await click('#bible-settings-close');
        }
      }
      await resize(390,844);
      for (const route of ['today','notes']) {
        await evaluate('location.hash=' + JSON.stringify(route));
        await wait(`!document.querySelector('#${route}').hidden`);
        if (route === 'notes') await wait("!document.querySelector('#notes-work').hidden");
        await evaluate("document.querySelector('main').scrollTop=0");
        await screenshot(route + '-390');
      }
      ws.close();
    } finally {
      browser.kill();
      await stopped;
    }
  } finally {
    if (server.listening) await new Promise<void>(done => server.close(() => done()));
  }
});
