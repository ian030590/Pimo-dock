// Checks route and new-chat dialog geometry at phone and desktop widths.
// Usage: node tests/spacing-ui-check.ts <screenshot-directory>
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { enroll, harness, loadStepUp } from './fixtures/harness.ts';

const output = process.argv[2];
assert.ok(output, 'Usage: node tests/spacing-ui-check.ts <screenshot-directory>');
const chrome = process.env.PM_CHROME || join(homedir(), 'Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
const routes = ['today','life','work','data','connections','approvals','activity','ledger',
  'todo','exercise','calendar','food','research','literature','files','agents','team','music','video','bible','notes'];

// Runs in Chromium so measurements include wrapping and the actual font metrics.
const audit = String.raw`(() => {
  const out = [], W = innerWidth;
  const shown = e => e.checkVisibility({visibilityProperty:true,opacityProperty:true}) && !e.closest('.sr-only,.skip-link:not(:focus)') && e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0;
  const name = e => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (e.classList.length ? '.' + [...e.classList].join('.') : '');
  const path = e => { const p = []; for (let n = e; n && n !== document.body && p.length < 4; n = n.parentElement) p.unshift(name(n)); return p.join(' > '); };
  const boxed = e => { const s = getComputedStyle(e); return /^(BUTTON|INPUT|SELECT|TEXTAREA|IMG|CANVAS|VIDEO)$/.test(e.tagName) ||
    (s.backgroundColor !== 'rgba(0, 0, 0, 0)' && s.backgroundColor !== 'transparent') || parseFloat(s.borderTopWidth) + parseFloat(s.borderLeftWidth) > 0; };
  const label = e => (e.textContent || e.value || e.placeholder || '').trim().replace(/\s+/g,' ').slice(0,24);
  const transparent = color => /^(?:transparent|rgba\([^)]*,\s*0\)|.*\/\s*0%?\))$/.test(color);
  const visibleBorder = (style, side) => parseFloat(style['border' + side + 'Width']) > 0 &&
    !['none','hidden'].includes(style['border' + side + 'Style']) &&
    !transparent(style['border' + side + 'Color']);
  const framed = (e,s) => {
    if (e.tagName === 'BUTTON' || (visibleBorder(s,'Left') && visibleBorder(s,'Right'))) return true;
    if (transparent(s.backgroundColor)) return false;
    for (let p = e.parentElement; p; p = p.parentElement) {
      const color = getComputedStyle(p).backgroundColor;
      if (!transparent(color)) return s.backgroundColor !== color;
    }
    return true;
  };
  const dialog = document.querySelector('dialog[open]');
  const view = dialog || document.querySelector('[data-view]:not([hidden])');
  const roots = dialog ? [dialog] : [view, document.querySelector('header'), document.querySelector('nav')].filter(Boolean);
  const scope = dialog || document.body;
  // Calendar cells and literature navigation rows are intentionally flush.
  const denseRows = '.month-grid, #calendar-grid, .ex-calendar, .ex-week, #lit-tree, #lit-tree button, #lit-items table, #lit-columns, #lit-list, #lit-list tr, #lit-list td';
  const hasContent = e => e.matches('button,input,select,textarea') || e.innerText?.trim();
  for (const parent of [scope, ...scope.querySelectorAll('*')]) {
    if (parent.childElementCount < 2 || !shown(parent)) continue;
    const siblings = [...parent.children].filter(shown).map(el => ({el, rect:el.getBoundingClientRect()}))
      .sort((a,b) => a.rect.left - b.rect.left);
    const rowBox = el => {
      const s = getComputedStyle(el);
      return s.backgroundImage !== 'none' ||
        s.backgroundColor !== 'rgba(0, 0, 0, 0)' ||
        [s.borderTopWidth,s.borderRightWidth,s.borderBottomWidth,s.borderLeftWidth].some(w => parseFloat(w) > 0);
    };
    const inlineRun = (a,b) => parent.closest('p') && [a.el,b.el].every(el => getComputedStyle(el).display === 'inline' && !el.matches('button,input,select,textarea'));
    for (let i = 0; i < siblings.length; i++) {
      const a = siblings[i];
      const b = siblings.slice(i + 1).find(({rect}) => rect.left > a.rect.left && rect.right > a.rect.right &&
        rect.top < a.rect.bottom && rect.bottom > a.rect.top);
      if (!b) continue;
      const gap = b.rect.left - a.rect.right;
      if (gap < 16 && !parent.matches(denseRows) && !inlineRun(a,b) && hasContent(a.el) && hasContent(b.el))
        out.push({kind:'horizontal-gap',gap,parent:path(parent),a:name(a.el),b:name(b.el)});
      if (W < 600 && rowBox(a.el) && rowBox(b.el) && Math.abs(a.rect.height - b.rect.height) > 1)
        out.push({kind:'uneven-row',parent:path(parent),a:name(a.el),b:name(b.el),heights:[a.rect.height,b.rect.height]});
    }
    if (parent === document.body || parent.matches(denseRows)) continue;
    const stacked = siblings.filter(({el,rect}) => rect.width > 1 && rect.height > 1 && hasContent(el))
      .sort((a,b) => a.rect.top - b.rect.top);
    for (const a of stacked) {
      const b = stacked.find(b => b !== a && b.rect.top >= a.rect.bottom - 1 &&
        b.rect.left < a.rect.right && b.rect.right > a.rect.left);
      if (!b || inlineRun(a,b)) continue;
      const gap = b.rect.top - a.rect.bottom;
      if (gap >= 16) continue;
      const upper = getComputedStyle(a.el), lower = getComputedStyle(b.el);
      if ((visibleBorder(upper,'Bottom') || visibleBorder(lower,'Top')) &&
        parseFloat(upper.paddingBottom) + parseFloat(lower.paddingTop) >= 16) continue;
      out.push({kind:'vertical-gap',gap,parent:path(parent),a:name(a.el),b:name(b.el)});
    }
  }
  for (const root of roots) for (const parent of [root, ...root.querySelectorAll('*')]) {
    if (!shown(parent)) continue;
    const ps = getComputedStyle(parent);
    const kids = [...parent.children].filter(k => shown(k) && getComputedStyle(k).position !== 'absolute' && getComputedStyle(k).position !== 'fixed' && getComputedStyle(k).display !== 'inline');
    for (let i = 1; i < kids.length; i++) {
      const a = kids[i-1].getBoundingClientRect(), b = kids[i].getBoundingClientRect();
      const vertical = b.top >= a.bottom - 1, horizontal = !vertical && b.left >= a.right - 1;
      const gap = vertical ? b.top - a.bottom : horizontal ? b.left - a.right : null;
      if (gap === null || gap >= 4 || parent.matches(denseRows)) continue;
      if (vertical && gap === 0 && a.left < b.right && b.left < a.right) {
        const upper = getComputedStyle(kids[i-1]), lower = getComputedStyle(kids[i]);
        if (parseFloat(upper.paddingBottom) > 0 && parseFloat(lower.paddingTop) > 0 &&
          (visibleBorder(upper, 'Bottom') || visibleBorder(lower, 'Top'))) continue;
      }
      if (!(label(kids[i-1]) || boxed(kids[i-1])) || !(label(kids[i]) || boxed(kids[i]))) continue;
      out.push({kind:'touching', gap:Math.round(gap*10)/10, dir: vertical ? 'v' : 'h', parent:path(parent), a:name(kids[i-1]) + ' "' + label(kids[i-1]) + '"', b:name(kids[i]) + ' "' + label(kids[i]) + '"'});
    }
    if (framed(parent,ps) && !/^(INPUT|SELECT|TEXTAREA|IMG|CANVAS|VIDEO)$/.test(parent.tagName) && label(parent)) {
      const r = parent.getBoundingClientRect(), range = document.createRange();
      range.selectNodeContents(parent);
      const t = range.getBoundingClientRect();
      const inset = Math.min(t.left - r.left, r.right - t.right);
      const tight = parent.tagName === 'BUTTON' ? 6 : 8;
      if (t.width && inset < tight && ps.textAlign !== 'center') out.push({kind:'inset', inset:Math.round(inset), el:path(parent), text:label(parent)});
    }
  }
  for (const e of view ? view.querySelectorAll('h1,h2,h3,p,label,button,input,select,textarea,li,a,span,td,th') : []) {
    if (!shown(e)) continue;
    const r = e.getBoundingClientRect();
    let scroller = e.parentElement;
    while (scroller && scroller !== view && scroller.scrollWidth <= scroller.clientWidth) scroller = scroller.parentElement;
    const clipped = scroller && scroller !== view && /^(auto|scroll)$/.test(getComputedStyle(scroller).overflowX) && scroller.getBoundingClientRect().right <= W + 1;
    const overflow = r.right > W + 1 && !clipped;
    const edge = W < 600 && (r.left < 12 || r.right > W - 12) && label(e) && !e.closest('nav,dialog');
    if (!overflow && !edge) continue;
    const walker = document.createTreeWalker(e,NodeFilter.SHOW_TEXT), range = document.createRange();
    let left = Infinity, right = -Infinity;
    for (let node; (node = walker.nextNode());) {
      for (const match of node.data.matchAll(/\S/gu)) {
        range.setStart(node,match.index);
        range.setEnd(node,match.index + match[0].length);
        for (const rect of range.getClientRects()) {
          if (!rect.width) continue;
          left = Math.min(left,rect.left);
          right = Math.max(right,rect.right);
        }
      }
    }
    if (left === Infinity) ({left,right} = r);
    if (overflow && right > W + 1) out.push({kind:'overflow', el:path(e), text:label(e), right:Math.round(right)});
    else if (edge && (left < 12 || right > W - 12)) out.push({kind:'edge', el:path(e), text:label(e), left:Math.round(left), right:Math.round(right)});
  }
  if (document.documentElement.scrollWidth > W + 1) out.push({kind:'page-scroll-x', scrollWidth:document.documentElement.scrollWidth});
  if (dialog?.id === 'agents-create') {
    const attach = dialog.querySelector('[aria-label="附加圖片"]').getBoundingClientRect();
    const field = dialog.querySelector('#agents-first-text').getBoundingClientRect();
    if (Math.abs(attach.height - field.height) > 1 || attach.height !== 44 || field.left - attach.right < 16)
      out.push({kind:'composer-size',attach:attach.height,textarea:field.height,gap:field.left - attach.right});
  }
  const seen = new Set();
  return out.filter(o => { const k = JSON.stringify(o); return !seen.has(k) && seen.add(k); });
})()`;

test('every route keeps space between boxes', async t => {
  assert.ok(existsSync(chrome), `Chromium not found at ${chrome}. Set PM_CHROME to the Chromium executable path.`);
  mkdirSync(output,{recursive:true});
  const h = await harness(t,{PM_MODULES_DIR:resolve('modules'),PM_PORT:'34871'});
  const { headers, device } = await enroll(h);
  await loadStepUp(h,device,headers);
  const server = serve({fetch:h.app.fetch,hostname:'127.0.0.1',port:h.config.port});
  try {
    await once(server,'listening');
    const profile = join(h.root,'chrome');
    const browser = spawn(chrome,['--headless','--remote-debugging-port=0','--user-data-dir=' + profile,'about:blank'],{stdio:'ignore'});
    try {
      await once(browser,'spawn');
      const active = join(profile,'DevToolsActivePort');
      for (const end = Date.now() + 15000; !existsSync(active); await delay(100)) assert.ok(Date.now() < end,'Chromium did not start');
      const port = readFileSync(active,'utf8').split('\n')[0];
      const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json() as {type:string;webSocketDebuggerUrl:string}[];
      const ws = new WebSocket(pages.find(page => page.type === 'page')!.webSocketDebuggerUrl);
      await once(ws,'open');
      let sequence = 0;
      const cdp = (method: string, params: object = {}) => new Promise<Record<string,any>>((accept,reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => reject(Error('CDP timeout: ' + method)),10000);
        ws.addEventListener('message',function receive(event: MessageEvent) {
          const data = JSON.parse(event.data);
          if (data.id !== id) return;
          clearTimeout(timer);
          ws.removeEventListener('message',receive);
          data.error ? reject(Error(data.error.message)) : accept(data.result);
        });
        ws.send(JSON.stringify({id,method,params}));
      });
      const evaluate = async (expression: string) => {
        const res = await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
        assert.equal(res.exceptionDetails,undefined,res.exceptionDetails?.exception?.description);
        return res.result.value;
      };
      const [name,value] = headers.Cookie.split('=');
      assert.ok((await cdp('Network.setCookie',{name,value,url:h.config.origin,httpOnly:true})).success);
      await cdp('Page.navigate',{url:h.config.origin + '/#today'});
      for (const end = Date.now() + 15000; await evaluate("document.body?.dataset.session") !== 'owner'; await delay(100)) assert.ok(Date.now() < end,'sign-in did not finish');
      const report: Record<string,{kind:string}[]> = {};
      for (const [vp,width,height] of [['phone',375,812],['desktop',1280,900]] as const) {
        const mobile = width < 1024;
        await cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:2,mobile});
        for (const route of routes) {
          await evaluate('location.hash=' + JSON.stringify('#' + route));
          await delay(900);
          const key = route + '-' + vp;
          report[key] = await evaluate(audit);
          // main is the scroll container, so page through it one screen at a time.
          for (let part = 1; part <= 4; part++) {
            const shot = await cdp('Page.captureScreenshot',{format:'png'});
            writeFileSync(join(output,key + (part > 1 ? '-' + part : '') + '.png'),Buffer.from(shot.data,'base64'));
            const moved = await evaluate("(() => { const m = document.querySelector('main'), before = m.scrollTop; m.scrollTop += m.clientHeight - 120; return m.scrollTop > before; })()");
            if (!moved) break;
            await delay(150);
          }
          await evaluate("document.querySelector('main').scrollTop = 0");
          if (route === 'agents') {
            await evaluate("document.getElementById('agents-new').click()");
            assert.equal(await evaluate("document.getElementById('agents-create').open"),true);
            const modal = 'agents-create-' + vp;
            report[modal] = await evaluate(audit);
            const shot = await cdp('Page.captureScreenshot',{format:'png'});
            writeFileSync(join(output,modal + '.png'),Buffer.from(shot.data,'base64'));
            await evaluate("document.getElementById('agents-create').close()");
          }
          console.log(key + ': ' + report[key].length + ' findings');
        }
      }
      writeFileSync(join(output,'report.json'),JSON.stringify(report,null,1));
      ws.close();
      const failures = Object.entries(report).flatMap(([page,findings]) => findings
        .filter(f => ['horizontal-gap','vertical-gap','touching','uneven-row','page-scroll-x','overflow','composer-size'].includes(f.kind))
        .map(f => ({page,...f})));
      assert.deepEqual(failures,[],JSON.stringify(failures,null,2));
    } finally {
      if (browser.exitCode === null && browser.signalCode === null && browser.pid !== undefined) {
        const stopped = once(browser,'exit');
        const force = setTimeout(() => browser.kill('SIGKILL'),5000);
        try {
          browser.kill('SIGTERM');
          await stopped;
        } finally {
          clearTimeout(force);
        }
      }
    }
  } finally {
    if (server.listening) await new Promise<void>(done => server.close(() => done()));
  }
});
