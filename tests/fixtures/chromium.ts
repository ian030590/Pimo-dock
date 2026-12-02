import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const chrome = join(homedir(), 'Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');

export async function until(description: string, ready: () => Promise<unknown>) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    if (await ready()) return;
    await delay(100);
  }
  assert.fail('Timed out waiting for ' + description);
}

export async function pageSocket(profile: string) {
  const active = join(profile,'DevToolsActivePort');
  await until('Chromium debugging port',async () => existsSync(active));
  const port = readFileSync(active,'utf8').split('\n')[0];
  const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json() as {type:string;webSocketDebuggerUrl:string}[];
  return new WebSocket(pages.find(page => page.type === 'page')!.webSocketDebuggerUrl);
}

export async function pageClient(ws: WebSocket, output: string) {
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
  async function capture(name: string) {
    const shot = await cdp('Page.captureScreenshot',{format:'png'});
    writeFileSync(join(output,name + '.png'),Buffer.from(shot.data,'base64'));
    return name + '.png';
  }
  async function screenshot(name: string) {
    await delay(300);
    assert.ok(await evaluate("document.querySelector('main').scrollWidth <= document.querySelector('main').clientWidth && document.documentElement.scrollWidth <= innerWidth"),name + ' overflows');
    await capture(name);
  }
  return { cdp, evaluate, click, wait, capture, screenshot };
}
