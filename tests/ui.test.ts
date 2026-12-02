import { gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { harness } from './fixtures/harness.ts';

const dir = new URL('../public/', import.meta.url);

test('UI assets are served with their content types and the same restrictive CSP as API errors', async t => {
  const { call } = await harness(t,{ PM_DEPLOY_DIR:'.' });
  const csp = (await call('/')).headers.get('content-security-policy');
  for (const policy of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self'", "connect-src 'self'", "worker-src 'self'", "manifest-src 'self'",
    "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'"]) assert.ok(csp?.split('; ').includes(policy));
  for (const [path, file, type] of [
    ['/', 'app.html', 'text/html'], ['/sw.js', 'sw.js', 'text/javascript'], ['/app.js', 'app.js', 'text/javascript'], ['/apps.js', 'apps.js', 'text/javascript'], ['/app.css', 'app.css', 'text/css'],
    ['/agents.page.js', 'agents.page.js', 'text/javascript'], ['/agents-chat.js', 'agents-chat.js', 'text/javascript'],
    ['/team.page.js', 'team.page.js', 'text/javascript'],
    ['/todo.page.js', 'todo.page.js', 'text/javascript'], ['/exercise.page.js', 'exercise.page.js', 'text/javascript'], ['/calendar.page.js', 'calendar.page.js', 'text/javascript'], ['/food.page.js', 'food.page.js', 'text/javascript'], ['/literature.page.js', 'literature.page.js', 'text/javascript'], ['/research.page.js', 'research.page.js', 'text/javascript'], ['/research-rag.page.js','research-rag.page.js','text/javascript'], ['/files.page.js', 'files.page.js', 'text/javascript'], ['/video.page.js', 'video.page.js', 'text/javascript'], ['/music.page.js', 'music.page.js', 'text/javascript'], ['/bible.page.js', 'bible.page.js', 'text/javascript'], ['/notes.page.js', 'notes.page.js', 'text/javascript'], ['/palette.css', 'palette.css', 'text/css'], ['/logo.svg', 'logo.svg', 'image/svg+xml'],
    ['/mark.svg', 'mark.svg', 'image/svg+xml'],
    ['/food-camera.page.js','food-camera.page.js','text/javascript'], ['/vendor/zxing-library-0.21.3/index.min.js','vendor/zxing-library-0.21.3/index.min.js','text/javascript'], ['/audit.js', 'audit.js', 'text/javascript'], ['/qr.js', 'qr.js', 'text/javascript'],
    ['/problem.js', 'problem.js', 'text/javascript'], ['/setup', 'setup.html', 'text/html'], ['/deploy', 'deploy.html', 'text/html']
  ]) {
    const response = await call(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type')?.split(';')[0], type);
    assert.equal(response.headers.get('content-security-policy'), csp);
    assert.equal(await response.text(), readFileSync(new URL(file, dir), 'utf8'));
  }
  for (const path of ['/sw.js','/vendor/zxing-library-0.21.3/index.min.js']) {
    const raw = await call(path, 'GET', undefined, {'Accept-Encoding':'gzip;q=0, *;q=1'});
    const gzip = await call(path, 'GET', undefined, {'Accept-Encoding':'gzip'});
    assert.equal(raw.headers.get('content-encoding'), null);
    assert.equal(gzip.headers.get('content-encoding'), 'gzip');
    assert.deepEqual(gunzipSync(Buffer.from(await gzip.arrayBuffer())), Buffer.from(await raw.arrayBuffer()));
    const cached = await call(path, 'GET', undefined, {'If-None-Match':gzip.headers.get('etag')!});
    assert.equal(cached.status, 304);
    assert.equal(await cached.text(), '');
    for (const header of ['vary','etag','content-security-policy','referrer-policy','x-content-type-options','x-frame-options','cross-origin-resource-policy','permissions-policy']) {
      assert.ok(cached.headers.has(header));
      assert.equal(cached.headers.get(header), raw.headers.get(header));
    }
    assert.equal(cached.headers.get('cache-control'), path === '/sw.js' ? 'no-cache' : 'public, max-age=31536000, immutable');
  }
  for (const path of ['/','/deploy','/setup','/api/audit']) assert.equal((await call(path)).headers.get('cache-control'), 'no-store');
  for (const size of [180, 192, 512]) {
    const response = await call(`/icon-${size}.png`);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), readFileSync(new URL(`icon-${size}.png`, dir)));
  }
  const manifest = await call('/manifest.webmanifest');
  assert.equal(manifest.headers.get('content-type'), 'application/manifest+json');
  assert.deepEqual((await manifest.json()).icons.map((icon: { src: string }) => icon.src), ['/icon-192.png', '/icon-512.png']);
  assert.equal((await call('/api/audit')).headers.get('content-security-policy'), csp);
});

test('public pages share the dark palette and six scripture highlights', () => {
  const palette = readFileSync(new URL('palette.css',dir),'utf8');
  assert.match(palette,/color-scheme: dark/);
  assert.match(palette,/--background: #121212/);
  assert.equal([...palette.matchAll(/--highlight-\w+: #/g)].length,6);
  for (const file of readdirSync(dir).filter(name => name.endsWith('.css') && name !== 'palette.css')) {
    assert.doesNotMatch(readFileSync(new URL(file,dir),'utf8'),/#[\da-f]{3,8}(?![\w-])|prefers-color-scheme/i);
  }
  for (const file of ['app.html','deploy.html','setup.html']) {
    assert.match(readFileSync(new URL(file,dir),'utf8'),/<meta name="theme-color" content="#121212">/);
  }
});

test('activity fetches earlier pages only to bridge a gap in the visible history', async () => {
  const { recentAudit } = await import(new URL('audit.js', dir).href);
  const rows = Array.from({length: 205}, (_,i) => ({seq: 205-i}));
  const requested: string[] = [];
  const api = (url: string) => {
    requested.push(url);
    return rows.filter(row => row.seq < Number(url.split('before=')[1] ?? Infinity)).slice(0,100);
  };
  assert.equal((await recentAudit(api,new Set(),null)).rows.length,100);
  assert.equal((await recentAudit(api,new Set(),2)).rows.length,205);
  assert.deepEqual(requested,['/api/audit','/api/audit','/api/audit?before=106','/api/audit?before=6']);
});

test('public pages use local assets and do not parse dynamic strings as markup', () => {
  for (const file of readdirSync(dir,{withFileTypes:true}).filter(entry=>entry.isFile()).map(entry=>entry.name)) {
    const source = readFileSync(new URL(file, dir), 'utf8');
    const resources = (file === 'logo.svg' || file === 'mark.svg') ? source.replace('xmlns="http://www.w3.org/2000/svg"', '') :
      file === 'literature.page.js' ? source.replace("link(item.DOI,'https://doi.org/'", '') :
      file === 'exercise.page.js' ? source.replace('https://www.youtube.com/watch?v=', '').replace("'http://www.w3.org/2000/svg'", "''") :
      file === 'qr.js' ? source.replace("'http://www.w3.org/2000/svg'", "''") : source;
    assert.doesNotMatch(resources, /蓋章|印章|示範資料|https?:\/\//iu, file);
    if (file.endsWith('.html')) {
      assert.match(source, /<link rel="icon" type="image\/svg\+xml" href="\/mark\.svg">/, file);
      assert.match(source, /<link rel="apple-touch-icon" href="\/icon-180\.png">\n  <link rel="manifest" href="\/manifest\.webmanifest">/, file);
      assert.doesNotMatch(source, /<style\b|\s(?:style|on\w+)\s*=|<script\b(?![^>]*\bsrc="\/[^/"])[^>]*>|<script\b[^>]*>[^<\s]/iu, file);
    }
    if (file.endsWith('.js')) assert.doesNotMatch(source, /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/u, file);
  }
  const home = readFileSync(new URL('app.html', dir), 'utf8');
  assert.equal(home.match(/<form id="quick-entry"[^]*?<\/form>/i)?.[0].match(/<input\b/giu)?.length, 1);
  assert.match(home, /<label for="entry-text">快速記錄<\/label>/);
  assert.match(home, /<input id="entry-text"[^>]+maxlength="180"/);
  for (const kind of ['expense', 'food', 'todo']) assert.ok(home.includes('data-kind="' + kind + '"'));
  for (const id of ['quick-entry', 'quick-slot', 'quick-dock', 'quick-feedback', 'undo-entry', 'todo-list', 'todo-exercise',
    'expense-lines', 'food-lines', 'approvals', 'approval-count']) assert.ok(home.includes('id="' + id + '"'));
  assert.match(home, /type="password" id="ec-token"/);
  assert.match(home, /<dialog id="exercise-sheet" aria-labelledby="exercise-heading">/);
  assert.doesNotMatch(home, /data-kind="exercise"/);
  assert.doesNotMatch(home, /id="(?:exercise-lines|done-total|approved-total|actions-total)"/);
  assert.match(home, /id="approvals" data-view/);
  assert.match(home, /href="#connections"[^\n]+設定<\/a>/);
  const setup = readFileSync(new URL('setup.html', dir), 'utf8');
  for (const id of ['enroll', 'recover']) assert.match(setup, new RegExp('<details>\\s*<summary>[^<]+</summary>\\s*<form id="' + id + '"'));
});

test('ledger is a Life subpage backed by finance and supports statement preview', () => {
  const html = readFileSync(new URL('app.html', dir), 'utf8');
  const view = html.match(/<section id="ledger"[^]*?<\/section>/)?.[0];
  assert.ok(view);
  assert.match(view, /href="#life" aria-label="返回生活"><svg class="icon"[^>]+><path [^>]+><\/svg><\/a><h1 tabindex="-1">記帳<\/h1>/);
  for (const id of ['ledger-prev', 'ledger-next', 'ledger-total', 'ledger-average', 'ledger-days', 'ledger-undo']) assert.ok(view.includes('id="' + id + '"'));
  assert.match(view, /<svg id="ledger-chart" role="img"/);
  assert.match(view, /<button[^>]*id="ledger-add"[^>]*>＋ 記一筆<\/button>/);
  const sheet = view.match(/<dialog id="ledger-sheet"[^]*?<\/dialog>/)?.[0];
  assert.ok(sheet);
  assert.deepEqual([...sheet.matchAll(/<input[^>]*name="([^"]+)"/g)].map(m => m[1]), ['amount', 'label', 'day']);
  assert.match(sheet, /name="amount"[^>]*inputmode="decimal"[^>]*autofocus/);
  for (const label of ['取消', '儲存', '刪除']) assert.ok(sheet.includes('>' + label + '</button>'));
  assert.ok(sheet.includes('id="expense-problem"'));
  const row = html.match(/<template id="ledger-line">([^]*?)<\/template>/)?.[1] ?? '';
  assert.match(row, /<li><button[^>]*aria-haspopup="dialog">[^]*?<time[^]*?<\/button><\/li>/);
  assert.doesNotMatch(row, /account-tag/);
  assert.equal(row.match(/<button\b/g)?.length, 1);
  const js = readFileSync(new URL('app.js', dir), 'utf8');
  assert.doesNotMatch(html + js, /NT\$/);
  assert.match(view, /id="import-password" type="password" autocomplete="off"/);
  assert.match(js, /fetch\('\/api\/finance\/preview'/);
  assert.match(js, /moduleRoutes\.find\(app => app\.id === route\)\?\.tab \?\? route/);
  assert.match(js, /route === 'ledger' \? readLedger\(readQuick, month\)/);
});

function catalogFixture() {
  const saved = new Map<string, string>(), announcements: string[] = [];
  let focused: Item | undefined;
  class Item {
    dataset = { id: '' };
    name = { textContent: '' };
    svg = { setAttribute() {}, append() {} };
    attributes = new Map<string, string>();
    firstElementChild = {
      setAttribute: (k: string, v: string) => this.attributes.set(k, v),
      removeAttribute: (k: string) => this.attributes.delete(k),
      lastElementChild: { hidden: false }, focus: () => { focused = this; }
    };
    querySelector(selector: string) { return selector === 'svg' ? this.svg : this.name; }
    closest() { return this; }
    get nextElementSibling(): Item | null { return items[items.indexOf(this) + 1] ?? null; }
  }
  const items: Item[] = [];
  const list = {
    children: items, classList: { toggle() {} }, addEventListener() {},
    replaceChildren(...tiles: Item[]) { items.splice(0, items.length, ...tiles); },
    insertBefore(item: Item, before: Item | null) {
      items.splice(items.indexOf(item), 1);
      items.splice(before ? items.indexOf(before) : items.length, 0, item);
    },
    onkeydown(_event: { key: string; altKey?: boolean; target: Item; preventDefault(): void }) {}
  };
  const elements: Record<string, unknown> = { 'module-list': list,
    'app-tile': { content: { firstElementChild: { cloneNode: () => new Item() } } } };
  const source = ['legacy.js', 'apps.js'].map(file => readFileSync(new URL(file, dir), 'utf8')
    .replace(/^import .*legacy.js';$/m, '').replace(/^export /gm, '')).join('\n');
  const render = runInNewContext(source + '\nsetupCatalog(announce)', {
    document: { addEventListener() {}, getElementById: (id: string) => elements[id], createElementNS: () => ({ setAttribute() {} }) },
    localStorage: { getItem: saved.get.bind(saved), setItem: saved.set.bind(saved), removeItem: saved.delete.bind(saved) },
    getComputedStyle: () => ({ gridTemplateColumns: '86px 86px' }), announce: (s: string) => announcements.push(s)
  });
  return { render, items, list, saved, announcements, ids: () => items.map(item => item.dataset.id), focused: () => focused };
}

test('each catalog tab renders its registry entries and only enabled destinations link', async () => {
  const { apps } = await import(new URL('apps.js', dir).href);
  const { render, items, ids } = catalogFixture();
  assert.doesNotMatch(readFileSync(new URL('app.html', dir), 'utf8'), /href="#play"/);
  for (const tab of ['life', 'work', 'data']) {
    render(tab);
    const entries = apps.filter((app: { tab: string }) => app.tab === tab);
    assert.deepEqual(ids(), entries.map((app: { id: string }) => app.id));
    for (const [index, item] of items.entries()) {
      const app = entries[index], enabled = Boolean(app.href && !app.module);
      assert.equal(item.name.textContent, app.name);
      assert.equal(item.attributes.get('aria-disabled'), String(!enabled));
      assert.equal(item.attributes.get('href'), enabled ? app.href : undefined);
      assert.equal(item.firstElementChild.lastElementChild.hidden, enabled);
    }
  }
  render('life', [{ id: 'finance', enabled: true }]);
  const ledger = items.find(item => item.name.textContent === '記帳')!;
  assert.equal(ledger.attributes.get('href'), '#ledger');
  assert.equal(ledger.firstElementChild.lastElementChild.hidden, true);
  render('life', [{ id: 'finance', enabled: false }]);
  assert.ok(items.includes(ledger));
  assert.equal(ledger.attributes.has('href'), false);
});

test('keyboard sorting keeps focus, announces the position and restores each tab across sessions', () => {
  const ui = catalogFixture(), finance = [{ id: 'finance', enabled: true }];
  ui.render('life');
  const rest = ui.ids().filter(id => !['calendar', 'ledger', 'food'].includes(id));
  ui.render('work');
  const work = ui.ids();
  ui.saved.set('pmeverything.apps.life', '["removed","calendar","ledger","calendar","todo"]');
  ui.render('life', finance);
  assert.ok(ui.saved.has('pimo.apps.life'));
  assert.ok(!ui.saved.has('pmeverything.apps.life'));
  assert.deepEqual(ui.ids(), ['calendar', 'ledger', 'food', ...rest]);
  assert.deepEqual(ui.ids().slice(-2), ['music', 'video']);
  const [calendar, ledger] = ui.items;
  ui.list.onkeydown({ key: 'ArrowRight', target: calendar, preventDefault: () => assert.fail('outside edit mode') });
  ui.list.onkeydown({ key: 'ArrowDown', altKey: true, target: calendar, preventDefault() {} });
  assert.deepEqual(ui.ids(), ['ledger', 'food', 'calendar', ...rest]);
  assert.equal(ui.focused(), calendar);
  assert.equal(ui.announcements.at(-1), '日曆，第 3 個，共 ' + ui.items.length + ' 個。');
  ui.list.onkeydown({ key: 'ArrowLeft', altKey: true, target: calendar, preventDefault() {} });
  const sorted = ['ledger', 'calendar', 'food', ...rest];
  assert.deepEqual(ui.ids(), sorted);
  assert.equal(ledger.attributes.get('href'), '#ledger');
  ui.render('work');
  assert.deepEqual(ui.ids(), work);
  const reload = catalogFixture();
  for (const [key, value] of ui.saved) reload.saved.set(key, value);
  reload.render('life');
  assert.deepEqual(reload.ids(), sorted);
  reload.saved.set('pimo.apps.work', 'invalid');
  reload.render('work');
  assert.deepEqual(reload.ids(), work);
});

test('locked ledger reads show the same cash month, including a lock notice when quick is disabled', async () => {
  const source = readFileSync(new URL('app.js', dir), 'utf8');
  const readLedger = runInNewContext('(' + source.match(/async function readLedger\([^]*?\n\}/)?.[0] + ')');
  for (const quick of [{ bankLocked: true, month: '2026-03', total: '20' }, null]) {
    const requests: string[] = [];
    const result = await readLedger((path: string) => {
      requests.push(path);
      if (path.includes('finance.month')) throw { code: 'bank_locked' };
      return quick;
    }, '2026-03');
    assert.deepEqual(requests, ['/api/read/finance.month?month=2026-03', '/api/read/quick.month?month=2026-03']);
    assert.deepEqual({ ...result }, quick ?? { bankLocked: true });
  }
  const offline = new Error('offline');
  await assert.rejects(readLedger(() => { throw offline; }, '2026-03'), offline);
});

test('unlocking an open bank form verifies the bank challenge and returns focus for a manual retry', async () => {
  const html = readFileSync(new URL('app.html', dir), 'utf8');
  assert.match(html, /<template id="bank-notice"><span>銀行紀錄已鎖定<\/span><button[^>]*type="button"[^>]*>解鎖銀行紀錄<\/button>/);
  const dialogs = [...html.matchAll(/<dialog id="(?:ledger|import)-sheet"[^>]*>([^]*?)<\/dialog>/g)];
  assert.equal(dialogs.length, 2);
  for (const [, dialog] of dialogs) {
    assert.match(dialog, /class="bank-notice" hidden/);
    assert.match(dialog, /<button[^>]*type="submit"/);
  }
  const source = readFileSync(new URL('app.js', dir), 'utf8');
  const functions = ['stepUp', 'bankUnlock'].map(name => source.match(new RegExp('async function ' + name + '\\([^]*?\\n\\}'))![0]);
  const calls: string[] = [];
  const PublicKeyCredential = { parseRequestOptionsFromJSON: (options: unknown) => options };
  const submit = { focus: () => calls.push('focus submit') };
  const notice = { hidden: false, closest: () => ({ querySelector: (s: string) => s === '.problem' ? {} : submit }) };
  const unlock = runInNewContext(functions.join('\n') + '\nbankUnlock', {
    window: { PublicKeyCredential }, PublicKeyCredential,
    api: (path: string, body: { challengeId?: string; response?: string }) => {
      calls.push(path);
      if (path.endsWith('/options')) return { options: {}, challengeId: 'challenge' };
      assert.deepEqual([body.challengeId, body.response], ['challenge', 'assertion']);
    },
    navigator: { credentials: { get: () => ({ toJSON: () => 'assertion' }) } }, announce: (s: string) => calls.push(s)
  });
  await unlock(notice);
  assert.equal(notice.hidden, true);
  assert.deepEqual(calls, ['/api/auth/bank/options', '/api/auth/bank/verify', 'focus submit', '已解鎖銀行紀錄，請再次送出。']);
});

test('ledger rows show signed amounts and only show creation time on the matching Taipei expense day, including after an edit', async () => {
  const { taipeiDay } = await import(new URL('audit.js', dir).href);
  const source = readFileSync(new URL('app.js', dir), 'utf8');
  const paint = runInNewContext([
    source.match(/^const signedNumbers = .+$/m)![0], source.match(/^const bankKinds = .+$/m)![0],
    source.match(/function signedMoney\([^]*?\n\}/)![0], source.match(/function paintLedgerLine\([^]*?\n\}/)![0], 'paintLedgerLine'
  ].join('\n'), {
    taipeiDay, ledgerTime: new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
    text: (el: { textContent: string }, value: string) => { el.textContent = value; }
  });
  const clock = { hidden: false, textContent: '' }, figure = { textContent: '' };
  let ariaLabel = '', transfer = false;
  const li = { firstElementChild: {
    querySelector: (selector: string) => selector === 'time' ? clock : selector === '.figure' ? figure : {},
    setAttribute: (_: string, label: string) => { ariaLabel = label; },
    classList: { toggle: (_: string, value: boolean) => { transfer = value; } }
  } };
  const line = { label: '晚餐', amount: '1200', created_at: Date.parse('2026-11-23T16:01:00Z') };
  for (const [day, expected] of [['2026-11-24', '00:01'], ['2026-11-23', ''], ['2026-11-24', '00:01']]) {
    paint(li, line, day);
    assert.equal(clock.hidden, !expected);
    assert.equal(clock.textContent, expected);
    assert.equal(figure.textContent, '-1,200');
  }
  for (const [kind, direction, expected, description] of [
    ['expense', 'in', '-1,200', '支出'], ['income', 'out', '+1,200', '收入'],
    ['transfer', 'out', '-1,200', '轉出'], ['transfer', 'in', '+1,200', '轉入']
  ]) {
    paint(li, { ...line, kind, direction }, '2026-11-24');
    assert.equal(figure.textContent, expected);
    assert.equal(transfer, kind === 'transfer');
    assert.equal(ariaLabel, '修改「晚餐」 ' + description + ' ' + expected);
  }
});

test('ledger day headings show numeric Taipei dates and nonzero income and expense apart', () => {
  const source = readFileSync(new URL('app.js', dir), 'utf8');
  const paint = runInNewContext([
    ...['timeFormat', 'monthDay', 'ledgerWeekday', 'numbers'].map(name => source.match(new RegExp('^const ' + name + ' = .+$', 'm'))![0]),
    ...['ledgerDate', 'paintLedgerDay'].map(name => source.match(new RegExp('function ' + name + '\\([^]*?\\n\\}'))![0]),
    'paintLedgerDay'
  ].join('\n'), { updateRows() {}, text: (el: { textContent: string }, value: string) => { el.textContent = value; } });
  const income = { textContent: '', hidden: false }, expense = { textContent: '', hidden: false };
  const heading = { firstChild: { textContent: '' }, lastChild: { children: [income, expense] } };
  for (const [day, total, gain, title, shown] of [
    ['2026-11-23', '1200', '0', '11/23 MON', ['支出 1,200']], ['2026-11-16', '0', '2980', '11/16 MON', ['收入 2,980']],
    ['2026-03-04', '0', '0', '3/4 WED', []], ['2026-03-05', '80', '500', '3/5 THU', ['收入 500', '支出 80']],
    ['2026-03-03', '18014398509481.982', '0', '3/3 TUE', ['支出 18,014,398,509,481.982']]
  ] as const) {
    paint({ firstChild: heading }, { day, total, income: gain, lines: [] });
    assert.equal(heading.firstChild.textContent, title);
    assert.deepEqual([income, expense].filter(el => !el.hidden).map(el => el.textContent), shown);
  }
});

test('ledger daily average uses Taipei elapsed days, whole past months and exact thousandths', () => {
  const source = readFileSync(new URL('app.js', dir), 'utf8');
  const stats = runInNewContext('(' + source.match(/function ledgerStats\([^]*?\n\}/)?.[0] + ')');
  const receipt = (month: string, total: string) => ({ month, total, days: [{ day: month + '-01', total }] });
  const leap = stats(receipt('2024-02', '435'), '2024-03-01');
  assert.equal(leap.amounts.length, 29);
  assert.equal(leap.average, 15n);
  assert.equal(leap.peak, 435000n);
  assert.equal(leap.amounts[28], 0n);
  assert.equal(stats(receipt('2026-11', '2.999'), '2026-11-02').average, 1n);
  assert.equal(stats(receipt('2026-11', '3'), '2026-11-02').average, 2n);
  assert.equal(stats(receipt('2026-11', '9007199254740993.499'), '2026-11-01').average, 9007199254740993n);
  assert.equal(stats({ month: '2026-11', days: [], total: '0' }, '2026-11-02').averageHeight, 0);
});

test('connections offers a local phone QR, a countdown and cancel; passkeys have no removal control', () => {
  const html = readFileSync(new URL('app.html', dir), 'utf8');
  const phone = html.match(/<section[^>]*aria-labelledby="phones-title"[^>]*>([^]*?)<\/section>/)?.[1];
  assert.ok(phone);
  assert.match(phone, />手機<\/h2>/);
  assert.match(phone, /id="passkeys"/);
  assert.match(phone, /id="phone-countdown"/);
  assert.match(phone, /用手機相機掃描，並在手機上建立通行密鑰。手機需能連到這個網站。/);
  assert.deepEqual([...phone.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(m => m[1]), ['加入手機', '取消']);
});

test('only an exact device fragment fills enrollment, clears history and focuses creation before any request', () => {
  const script = readFileSync(new URL('setup.js', dir), 'utf8').replace(/^import [^\n]+\n/, '');
  const token = 'a_-' + '9'.repeat(40);
  for (const hash of ['#device=' + token, '#device=' + token + 'a', '#device=' + token.slice(1), '#other=' + token]) {
    const steps: string[] = [];
    const details = { open: false }, create = { focus: () => steps.push('focus') };
    const field = { value: '', addEventListener() {} };
    const form = { closest: () => details, querySelector: () => create, addEventListener() {} };
    runInNewContext(script, {
      document: { getElementById: (id: string) => id === 'token' ? field : form, querySelector: () => ({}) },
      window: { addEventListener() {} }, location: { hash, pathname: '/setup', search: '?lang=zh' },
      history: { replaceState: (_: unknown, __: unknown, url: string) => steps.push(url) },
      request: () => assert.fail('Opening a device link must wait for the owner before making a request')
    });
    const valid = hash === '#device=' + token;
    assert.equal(field.value, valid ? token : '');
    assert.equal(details.open, valid);
    assert.deepEqual(steps, valid ? ['/setup?lang=zh', 'focus'] : []);
  }
});

test('approval details contain the full evidence and the scheduled controls stay outside the disclosure', () => {
  const html = readFileSync(new URL('app.html', dir), 'utf8');
  const row = html.match(/<template id="approval-template">([^]*?)<\/template>/)?.[1];
  assert.ok(row);
  const [visible, disclosure] = row.split('<details>');
  assert.match(visible, /class="countdown"/);
  assert.match(visible, /data-decision="cancel"/);
  const details = disclosure.split('</details>')[0];
  for (const field of ['summary', 'input', 'payloadHash']) assert.ok(details.includes('data-field="' + field + '"'));
  assert.doesNotMatch(details, /approval-excerpt/);
});

test('deploy retains its independent approval and cancellation path', async t => {
  assert.equal((await (await harness(t)).call('/deploy')).status,404);
  const { call } = await harness(t,{PM_DEPLOY_DIR:'.'});
  const page = await (await call('/deploy')).text();
  assert.match(page, /src="\/deploy\.js"/);
  assert.doesNotMatch(page, /src="\/app\.js"/);
  const script = await (await call('/deploy.js')).text();
  for (const snippet of ["request('/api/deployments')", "request('/api/auth/step-up/options', {})",
    'navigator.credentials.get({ publicKey })', "request('/api/auth/step-up/verify',", "request(base + '/approve', { payloadHash: row.payloadHash })",
    "request(base + '/cancel', {})"]) assert.ok(script.includes(snippet), snippet);
});

test('agent markdown creates literal text and structural elements only', async t => {
  class Element {
    localName: string;
    textContent = '';
    children: (Element|string)[] = [];
    constructor(tag: string) { this.localName = tag; }
    append(...nodes: (Element|string)[]) { this.children.push(...nodes); }
  }
  const old = Object.getOwnPropertyDescriptor(globalThis,'document');
  Object.defineProperty(globalThis,'document',{configurable:true,value:{createElement:(tag:string) => new Element(tag)}});
  t.after(() => { if (old) Object.defineProperty(globalThis,'document',old); else Reflect.deleteProperty(globalThis,'document'); });
  const {markdown} = await import(new URL('agents-chat.js',dir).href);
  const root = markdown('**重要** 和 \x60程式\x60\n\n- <img onerror=x>\n- 文字\n1. 順序\n\x60\x60\x60js\n<script>alert(1)</script>\n\x60\x60\x60') as Element;
  const blocks = root.children as Element[];
  assert.deepEqual(blocks.map(n => n.localName),['p','ul','ol','pre']);
  assert.deepEqual(blocks[0].children.filter(n => n instanceof Element).map(n => n.localName),['strong','code']);
  assert.deepEqual((blocks[1].children[0] as Element).children,['<img onerror=x>']);
  assert.equal(blocks[3].textContent,'<script>alert(1)</script>');
});

test('agent questions require every answer and preserve option order and typed answers', async () => {
  const {answersFor,requestText} = await import(new URL('agents-chat.js',dir).href);
  const questions = [{question:'__proto__',options:[{label:'甲'},{label:'乙'}]},{question:'原因',options:[]}];
  const picks = [{selected:new Set([1,0]),other:false,typed:''},{selected:new Set(),other:true,typed:' '}];
  assert.equal(answersFor(questions,picks),null);
  picks[1].typed = ' 我的原因 ';
  assert.deepEqual(Object.entries(answersFor(questions,picks)),[['__proto__','甲, 乙'],['原因','我的原因']]);
  assert.deepEqual(requestText('Edit',{file_path:'p',old_string:'a\nb',new_string:'c\nd'}),[
    {text:'p'},{text:'- a',className:'agent-removed'},{text:'- b',className:'agent-removed'},
    {text:'+ c',className:'agent-added'},{text:'+ d',className:'agent-added'}
  ]);
});

test('agent push opens the matching local chat and focuses its existing window', async () => {
  const handlers = new Map();
  const calls: string[] = [];
  const url = '/#agents/8c67b19b-17a7-416f-bb4f-ba955b2875c2';
  const origin = 'https://pimo.test';
  const win = {url:origin+'/',navigate:(path:string) => {
    calls.push(path);
    return Promise.resolve({focus:() => calls.push('focus')});
  }};
  const self = {location:{origin},addEventListener:handlers.set.bind(handlers),
    registration:{showNotification:(_:string,opts:{data:{url:string}}) => calls.push(opts.data.url)},
    clients:{matchAll:async () => [win]}};
  runInNewContext(readFileSync(new URL('sw.js',dir),'utf8'),{self,URL});
  let done;
  const waitUntil = (value:Promise<unknown>) => { done = value; };
  for (const path of [url,origin+url,url+'/extra','/#agents/invalid']) {
    handlers.get('push')({data:{json:() => ({url:path})},waitUntil});
    handlers.get('notificationclick')({notification:{data:{url:path},close(){}},waitUntil});
    await done;
  }
  assert.deepEqual(calls,[url,url,'focus']);
});

test('calendar headers provide a single named add control', () => {
  const html = readFileSync(new URL('app.html', dir), 'utf8');
  for (const [page, label] of [['calendar', '新增行程'], ['exercise', '規劃運動']]) {
    const header = html.split('<section id="' + page + '"')[1].split('</header>')[0];
    assert.equal(header.match(/<button\b/g)?.length, 1);
    assert.ok(header.includes('id="' + page + '-new"'));
    assert.ok(header.includes('aria-label="' + label + '"'));
  }
});

test('static research headings include the topic title before the RAG sections',()=>{
  const html=readFileSync(new URL('app.html',dir),'utf8');
  const detail=html.slice(html.indexOf('<div id="research-detail">'),html.indexOf('<dialog id="research-picker"'));
  assert.match(detail,/<h2 id="research-topic-title" tabindex="-1" hidden><\/h2>[^]*<h3>文獻<\/h3>/);
});

function cssRules(file:string,baseOnly=false) {
  let css=readFileSync(new URL(file,dir),'utf8').replace(/\/\*[^]*?\*\//g,'');
  if(baseOnly) css=css.replace(/@media[^{}]*\{(?:[^{}]|\{[^{}]*\})*\}/g,'');
  return Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g),([,selector,body])=>({
    selector:selector.trim().replace(/\s*,\s*/g,','),
    properties:new Map(Array.from(body.matchAll(/([\w-]+)\s*:\s*([^;]+?)(?:;|$)/g),
      ([,name,value])=>[name,value.trim()]))
  }));
}

test('all text fields share the rail shadow and lift, including dynamic fields and dialog inputs',()=>{
  const sheets=readdirSync(dir).filter(name=>name.endsWith('.css'));
  const rules=sheets.flatMap(file=>cssRules(file));
  const palette=cssRules('palette.css');
  const focused=palette.filter(rule=>rule.selector.startsWith(':is(input') && rule.selector.endsWith('):focus'));
  assert.equal(focused.length,1);
  const {selector,properties}=focused[0];
  const parts=selector.slice(4,-7).split(/,(?![^()]*\))/);
  const input=parts.find(part=>part.startsWith('input:not('));
  assert.ok(input);
  const excluded=new Set(Array.from(input.matchAll(/\[type=([a-z]+)\]/g),m=>m[1]));
  assert.deepEqual(excluded,new Set('checkbox radio range file color submit button reset hidden'.split(' ')));
  const inputSelector='input:not('+[...excluded].map(type=>'[type='+type+']').join(',')+')';
  assert.deepEqual(new Set(parts),new Set([inputSelector,'textarea','select','[contenteditable]:not([contenteditable=false])']));
  const shared=selector.slice(0,-6);
  const ring=':focus-visible:not(:where('+parts.join(',')+'))';
  assert.ok(palette.find(rule=>rule.selector===ring)?.properties.has('outline'));
  assert.equal(properties.get('outline'),'none');
  const transform=properties.get('transform')??'';
  const lift=transform.match(/translateY\((-?[\d.]+)px\)/);
  assert.ok(lift && Number(lift[1])<=-2);
  const scale=transform.match(/scale\(([\d.]+),\s*([\d.]+)\)/);
  assert.ok(scale && Number(scale[1])>=Number(scale[2]) && Number(scale[2])>1);
  assert.equal(properties.get('box-shadow'),'var(--lift-shadow)');
  assert.equal(properties.get('border-color'),'transparent');
  assert.equal(properties.get('background-color'),'var(--surface-active)');
  const tokens=palette.find(r=>r.selector===':root')!.properties;
  assert.match(tokens.get('--lift-shadow')??'',/0 6px 18px [^,]+,\s*0 1px 3px var\(--overlay\)/);
  assert.equal(tokens.get('--lift-time'),'120ms');
  const reduced=readFileSync(new URL('palette.css',dir),'utf8').match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*:root\s*\{([^}]*)/);
  assert.match(reduced?.[1]??'',/--entry-focus-transform:\s*none\b/);
  assert.match(transform,/var\(--entry-focus-transform,/);
  assert.equal(rules.find(r=>r.selector==='#rail-toggle:is(:active,.pressed)')?.properties.get('box-shadow'),properties.get('box-shadow'));
  for(const target of [shared,'#rail-toggle'])
    assert.match(rules.find(r=>r.selector===target)?.properties.get('transition')??'',/var\(--lift-time\)/);

  const html=readFileSync(new URL('app.html',dir),'utf8');
  const ids=new Set<string>();
  for(const [,tag,attrs] of html.matchAll(/<(input|textarea|select)\b([^>]*)>/gi)) {
    const id=attrs.match(/\bid="([^"]+)"/)?.[1], type=attrs.match(/\btype="([^"]+)"/)?.[1]??'text';
    if(!id || tag==='input' && excluded.has(type)) continue;
    ids.add(id);
    assert.ok(parts.includes(tag==='input'?inputSelector:tag),id);
  }
  assert.ok(ids.size);
  for(const rule of rules.filter(r=>r.selector.includes(':focus'))) {
    if(rule.selector===selector || rule.selector===ring) continue;
    const competing=[...rule.properties].filter(([name])=>/^(?:outline(?:-color)?|box-shadow|border(?:-color)?|transform)$/.test(name));
    if(!competing.length) continue;
    for(const id of rule.selector.matchAll(/#([\w-]+)/g)) assert.ok(!ids.has(id[1]),rule.selector);
    if(competing.every(([name,value])=>name==='outline' && value==='none')) continue;
    const nonEntry=/(?:^|[ >+~])(?:button|a|#rail-toggle|\.nav-link)(?=[:.#\[]|$)/;
    assert.ok(rule.selector.split(/,(?![^()]*\))/).every(branch=>
      !branch.includes(':focus-within') && (nonEntry.test(branch.trim().split(/\s+/).at(-1)!) ||
        branch==='#bible .spacing-options :focus-visible + span')),rule.selector);
  }
});

test('scrolling containers leave paint space for focused text fields',()=>{
  const rules=cssRules('app.css');
  for(const [selector,property] of [
    ['#lit-work','padding-block'],['#agents #agents-dock','padding'],['#agents #agents-stream','padding'],
    ['dialog','padding'],['#exercise .ex-scroll','padding'],['#research #research-choices','padding']
  ]) {
    const value=rules.filter(r=>r.selector===selector && r.properties.has(property)).at(-1)?.properties.get(property);
    assert.ok(value,selector);
    for(const dimension of value.split(/\s+/)) {
      const length=dimension.match(/^([\d.]+)(px|rem)$/);
      assert.ok(length && Number(length[1])*(length[2]==='rem'?16:1)>=8,selector);
    }
  }
  for(const rule of rules.filter(r=>r.selector.includes('.agent-compose'))) {
    assert.doesNotMatch(rule.properties.get('overflow')??'',/hidden|clip|auto|scroll/);
    assert.ok(!rule.selector.includes(':focus-within') ||
      ![...rule.properties.keys()].some(k=>/^(border|outline|box-shadow)/.test(k)));
  }
});

test('rail chevrons have a transparent resting state, keyboard focus, and a raised press',()=>{
  const html=readFileSync(new URL('app.html',dir),'utf8');
  const button=html.match(/<button\b[^>]*\bid="rail-toggle"[^>]*>/)?.[0];
  assert.ok(button);
  assert.ok(!button.match(/class="([^"]*)"/)?.[1].split(/\s+/).includes('button'));
  const rules=cssRules('app.css',true);
  const properties=(selector:string)=>{
    const matches=rules.filter(r=>r.selector===selector);
    assert.ok(matches.length,selector);
    return new Map(matches.flatMap(rule=>[...rule.properties]));
  };
  const rest=properties('#rail-toggle');
  assert.match(rest.get('border')??'',/^(?:none|0(?:px)?)$/);
  assert.equal(rest.get('outline'),'none');
  assert.match(rest.get('background')??'',/^(?:none|transparent)$/);
  assert.equal(rest.get('color'),'var(--navigation-inactive)');
  assert.equal(rest.get('color'),properties('.nav-link').get('color'));
  assert.match(properties('#rail-toggle:focus-visible:not(.pointer-focus)').get('outline')??'',/var\(--focus\)/);
  const pressed=properties('#rail-toggle:is(:active,.pressed)');
  const transform=pressed.get('transform')??'';
  const lift=transform.match(/translateY\(\s*(-?[\d.]+)px\s*\)/);
  const scale=transform.match(/scale\(\s*([\d.]+)\s*,\s*([\d.]+)\s*\)/);
  assert.ok(lift && Number(lift[1])<0);
  assert.ok(scale && Number(scale[1])>=Number(scale[2]) && Number(scale[2])>1);
  assert.ok(pressed.has('box-shadow') && pressed.get('box-shadow')!=='none');
  for(const rule of rules.filter(r=>r.selector.includes(':active') && r.properties.has('scale'))) {
    assert.match(rule.selector,/:not\(\s*:where\(#rail-toggle\)/);
  }
});

test('rail toggle restores the desktop preference and works when storage is unavailable',()=>{
  const source=readFileSync(new URL('app.js',dir),'utf8');
  const toggleSource=source.slice(source.indexOf('function rail(collapsed)'),source.indexOf("$('rail-nav').insertBefore"));
  const stored=new Map([['pimo.rail.collapsed','true']]);
  let collapsed=false;
  const attrs=new Map();
  const classes=new Set<string>();
  const button={onclick:()=>{},title:'',setAttribute:attrs.set.bind(attrs),setPointerCapture(){},
    classList:{add:(...names:string[])=>names.forEach(n=>classes.add(n)),remove:(name:string)=>classes.delete(name)},
    onpointerdown:(_e:{isPrimary:boolean;button:number;pointerId:number})=>{},onpointerup(){},onpointercancel(){},onkeydown(){},onblur(){}};

  const context={$:()=>button,document:{body:{classList:{toggle:(_key:string,value:boolean)=>{collapsed=value;}}}}};
  runInNewContext(toggleSource,{...context,localStorage:{getItem:stored.get.bind(stored),setItem:stored.set.bind(stored)}});
  assert.equal(collapsed,true); assert.equal(attrs.get('aria-label'),'展開導覽');
  const press=()=>button.onpointerdown({isPrimary:true,button:0,pointerId:1});
  press(); assert.deepEqual([...classes].sort(),['pointer-focus','pressed']);
  button.onpointerup(); assert.deepEqual([...classes],['pointer-focus']);
  button.onkeydown(); assert.equal(classes.size,0);
  press(); button.onpointercancel(); button.onblur(); assert.equal(classes.size,0);
  button.onclick();
  assert.equal(attrs.get('aria-expanded'),'true'); assert.equal(stored.get('pimo.rail.collapsed'),'false');
  runInNewContext(toggleSource,context);
  button.onclick(); assert.equal(collapsed,true);
});

test('literature polling preserves focus and settings, and phone history restores each screen',async()=>{
  let focused:Element|undefined;
  class Element {
    value=''; open=false; children:Element[]=[]; dataset:Record<string,string>={}; style={setProperty(){}}; textContent='';
    clientWidth=1000; attrs=new Map<string,string>(); checked=false;
    placeholder=''; elements:Record<string,Element>={};
    onsubmit!:(e:{preventDefault():void})=>void; onclose?:()=>void;
    close(){this.open=false;this.onclose?.();}
    onchange!:()=>void; ondblclick!:()=>void;
    onpointerdown!:(e:{button:number;pointerId:number;clientX:number;preventDefault():void})=>void;
    onpointermove!:(e:{pointerId:number;clientX:number})=>void;
    onlostpointercapture!:()=>void;
    setPointerCapture(){}
    onkeydown!:(event:{key:string;preventDefault():void})=>void;
    replaceChildren(...kids:Element[]){this.children=kids;}
    append(...kids:Element[]){this.children.push(...kids);}
    onclick!:(e:{target?:Element;preventDefault?:()=>void})=>void;
    getBoundingClientRect(){return {width:150};}
    parentElement={style:{}};
    get lastElementChild(){return this.children.at(-1);}
    get firstElementChild(){return this.children[0];}
    focus(){focused=this;}
    get content(){return this;}
    querySelector(){return this;}
    cloneNode(){return new Element();}
    get firstChild(){return this.children[0];}
    setAttribute(k:string,v:string){this.attrs.set(k,String(v));}
    getAttribute(k:string){return this.attrs.get(k);}
    contains(){return false;} showModal(){this.open=true;}
  }
  const source=readFileSync(new URL('literature.page.js',dir),'utf8')
    .replace(/^import .*$/m,'').replace('export function setup','function setup');
  const events=new Map<string,()=>void>();
  const states:unknown[]=[null];
  const history={get state(){return states.at(-1);},pushState(value:unknown){states.push(value);},
    back(){states.pop();events.get('popstate')!();}};
  const media={matches:true,addEventListener(){}};
  const stored=new Map<string,string>();
  const setup=runInNewContext(source+'\nsetup',{
    node:(_tag:string,text='')=>Object.assign(new Element(),{textContent:text}),localStorage:{getItem:stored.get.bind(stored),setItem:stored.set.bind(stored)},getComputedStyle:()=>({fontSize:'16px'}),document:{},ResizeObserver:class { observe(){} },URLSearchParams,history,location:{hash:'#literature'},
    window:{addEventListener:(key:string,fn:()=>void)=>events.set(key,fn),matchMedia:()=>media}
  });
  let writes=0, state='', checks=0;
  const elements=new Map<string,Element>();
  const $=(id:string)=>{
    if(!elements.has(id)) elements.set(id,new Element());
    return elements.get(id)!;
  };
  Object.defineProperty($('lit-state'),'textContent',{get:()=>state,set:value=>{writes++;state=value;}});
  const info={synced:1,count:0,attachments:0,collections:[]};
  const item={key:'BOOK0001',title:'研究',itemType:'book',creators:[],tags:[],abstractNote:'',date:'Autumn 2026',dateAdded:'2026-10-01T00:00:00Z'};
  let pendingList:Promise<unknown>|undefined, pendingDetail:Promise<unknown>|undefined;
  const auto={checked:2,error:null as string|null,paused:false};
  const saved={zotero:{userId:'123'},webdav:{region:'eu',username:'reader'}};
  let submitted:unknown;
  const options={$,api:async(path:string,change?:{webdav?:{username?:string}})=>{

    if(path.endsWith('/check')) {checks++;throw Error();}
    if(path.endsWith('/connection')) {
      if(change) {
        submitted=change;
        if(change.webdav?.username) saved.webdav.username=change.webdav.username;
      }
      return {zotero:true,webdav:true,saved,auto,changed:!!change && !!Object.keys(change).length};
    }
    if(path.endsWith('/literature.collections')) return info;
    if(path.includes('literature.detail')) return pendingDetail??{item,attachments:[],collections:[]};
    return pendingList??[item];
  },command:()=>assert.fail('background check called command')};
  const page=setup(options);
  $('lit-search').value='研究';
  $('lit-dialog').showModal();
  page.check();
  const poll=async()=>page.render(await page.read());
  await poll(); await poll();
  assert.doesNotMatch(state,/上次檢查/);
  auto.checked=info.synced+59_999; await poll();
  assert.equal(writes,1);
  auto.checked++; await poll();
  assert.match(state,/上次同步.*上次檢查/);
  auto.error='network'; await poll();
  assert.match(state,/自動同步失敗，稍後重試/);
  auto.paused=true; await poll();
  assert.match(state,/自動同步已暫停，請在連線設定更新 Zotero 金鑰/);
  assert.equal($('lit-search').value,'研究'); assert.equal($('lit-dialog').open,true);
  assert.equal(checks,1);
  $('lit-tree').children[0].onclick({});
  await poll();
  assert.equal($('lit-work').dataset.screen,'items');
  $('lit-list').children[0].onclick({});
  await poll();
  assert.equal($('lit-work').dataset.screen,'detail');
  assert.equal(focused,$('lit-title'));
  assert.equal(focused.textContent,'書籍');
  const [title,infoSection,librarySection]=$('lit-detail').children;
  assert.equal(title.textContent,item.title);
  assert.equal($('lit-detail').children.length,3);
  assert.equal(librarySection.firstChild.textContent,'文獻庫與分類');
  const fields=infoSection.children[1].children.flatMap(field=>field.children.map(String));
  assert.ok(fields.includes(item.date));
  assert.ok(fields.includes(new Date(item.dateAdded).toLocaleString('zh-TW')));
  $('lit-back').onclick({preventDefault(){}});
  await poll();
  assert.equal($('lit-work').dataset.screen,'items');
  history.back(); await poll();
  assert.equal($('lit-work').dataset.screen,'collections');
  assert.equal(states.length,1);

  media.matches=false;
  const next={...item,key:'BOOK0002'};
  const list=Promise.withResolvers<unknown>(), detail=Promise.withResolvers<unknown>();
  pendingList=list.promise;
  $('lit-tree').children.at(-1)!.onclick({});
  pendingDetail=detail.promise;
  $('lit-list').children[0].onclick({});
  list.resolve([next]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual($('lit-list').children.map(row=>row.dataset.key),[next.key]);
  detail.resolve({item,attachments:[],collections:[]});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal($('lit-detail').dataset.key,'');

  pendingList=Promise.resolve([next,item]);
  const snapshot=await page.read();
  pendingDetail=Promise.resolve({item:next,attachments:[],collections:[]});
  $('lit-list').children[0].onclick({});
  page.render(snapshot);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal($('lit-list').children.length,2);
  assert.equal($('lit-detail').dataset.key,next.key);

  const added=$('lit-choices').children[5].firstChild;
  added.checked=true; added.onchange();
  assert.equal($('lit-columns').children.at(-1)!.dataset.key,'dateAdded');
  const creator=$('lit-columns').children[1].lastElementChild!;
  const right={key:'ArrowRight',preventDefault(){}};
  creator.onkeydown(right);
  const layout=()=>JSON.parse(stored.get('pimo.literature.layout')!);
  assert.equal(layout().sizes.creator,166);
  creator.ondblclick(); assert.equal(layout().sizes.creator,undefined);
  assert.ok(layout().visible.includes('dateAdded'));
  const tree=$('lit-tree-resize');
  tree.ondblclick();
  tree.onkeydown(right); assert.equal(layout().sizes.tree,166);
  tree.ondblclick(); assert.equal(layout().sizes.tree,undefined);
  creator.onpointerdown({button:0,pointerId:1,clientX:20,preventDefault(){}});
  creator.onpointermove({pointerId:1,clientX:60}); creator.onlostpointercapture();
  assert.equal(layout().sizes.creator,190);
  elements.clear(); setup(options);
  assert.ok($('lit-columns').children.some(th=>th.dataset.key==='dateAdded'));
  assert.equal(($('lit-colgroup').children[1].style as {width?:string}).width,'190px');

  const form=$('lit-form'),controls=form.elements;
  for(const name of ['userId','region','username','apiKey','password','clearZ','clearW']) controls[name]=new Element();
  let saving:Promise<void>|undefined;
  const settingsPage=setup({...options,command:(run:()=>Promise<void>)=>{saving=run();}});
  settingsPage.render(await settingsPage.read());
  $('lit-settings').onclick({});
  assert.deepEqual([controls.userId.value,controls.region.value,controls.username.value],['123','eu','reader']);
  assert.deepEqual([controls.apiKey.placeholder,controls.password.placeholder],['已儲存','已儲存']);
  controls.username.value='new@example.com';
  form.onsubmit({preventDefault(){}});
  await saving;
  assert.deepEqual(JSON.parse(JSON.stringify(submitted)),{webdav:{username:'new@example.com'}});
  assert.equal($('lit-dialog').open,false);
  assert.equal($('lit-state').textContent,'連線設定已儲存');
  $('lit-settings').onclick({});
  assert.equal(controls.username.value,'new@example.com'); assert.equal(controls.region.value,'eu');
  assert.equal(controls.password.value,''); assert.equal(controls.password.placeholder,'已儲存');
  form.onsubmit({preventDefault(){}});
  await saving;
  assert.equal($('lit-state').textContent,'沒有變更');

});
