import { node, browserProblem, passkeyProblem, request, showProblem } from './problem.js';
import { apps, setupCatalog } from './apps.js';
import { recentAudit, taipeiDay } from './audit.js';
import { renderQr } from './qr.js';

const $ = id => document.getElementById(id);
const text = (el, value) => { if (el.textContent !== value) el.textContent = value; };
const moduleRoutes = apps.filter(app => app.href === '#' + app.id);
const pages = new Map();
const labels = { today: '今天', life: '生活', work: '工作', data: '學習', connections: '設定', approvals: '待核可', activity: '活動紀錄',
  ...Object.fromEntries(moduleRoutes.map(app => [app.id, app.name])) };
const services = ['Google 日曆', 'YouTube', '玉山銀行', '臺北富邦銀行', '第一銀行', '街口支付',
  'Google Apps Script 團隊 PM', 'Claude Code', 'Codex', 'Hermes', 'Dropbox', 'Google Drive', 'pCloud 備份'];
const timeFormat = (options, locale = 'zh-TW') => new Intl.DateTimeFormat(locale, { timeZone: 'Asia/Taipei', ...options });
const date = timeFormat({ month: 'long', day: 'numeric' });
const weekday = timeFormat({ year: 'numeric', weekday: 'long' });
const timestamp = timeFormat({ year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const events = new Map();
const approvalNodes = new Map();
let current, lastUpdate, firstVisibleSeq, hasEarlier = false;
let revision = 0, refreshing = false, busy = false, signedOut = false;
let route, phonePage, pairing, requestedExercise;
let ledgerMonth, ledgerReceipt, expenseOpener, ledgerUndo;

function announce(message) { text(document.querySelector('dialog[open] > [role="status"]') ?? $('announcer'), message); }
function actorName(actor) {
  if (actor === 'owner') return '擁有者';
  if (actor === 'system') return '系統';
  if (actor === 'system:delivery') return '版本交付系統';
  return actor.startsWith('agent:') ? '代理程式 ' + actor.slice(6) : actor;
}
const states = new Map(Object.entries({
  pending: '待核可', scheduled: '已排程', executing: '執行中', succeeded: '已完成', failed: '失敗',
  cancelled: '已取消', rejected: '已拒絕', expired: '已過期', needs_attention: '需要查看', undo: '復原',
  login: '已登入', logout: '已登出', step_up: '已再次驗證身分', enrolled: '已登錄通行密鑰', recovered: '已復原帳號',
  bank_unlock: '已解鎖銀行紀錄',
  recovery_started: '開始復原帳號', passkeys_listed: '已查看通行密鑰', device_token_issued: '已核發裝置權杖',
  device_enrolled: '已新增裝置', passkey_deleted: '已移除通行密鑰', candidate_rejected: '已拒收版本',
  activating: '正在上線', live: '已上線', rolled_back: '已回復原版本'
}));

async function api(path, body, signal) {
  try { return await request(path, body, signal); }
  catch (error) {
    if (error.httpStatus === 401 && error.code !== 'auth_failed') {
      if (!signedOut) {
        signedOut = true;
        if ($('food-sheet').open) $('food-sheet').close();
        pages.get('exercise')?.reset();
        pages.get('agents')?.render(null);
        if ($('ledger-sheet').open) closeExpense();
        if ($('import-sheet').open) closeImport();
        leavePhones();
        revision++;
        document.body.dataset.session = 'guest';
        $('workspace').hidden = $('loading').hidden = $('refresh-problem').hidden = $('command-problem').hidden = true;
        $('signin').hidden = false;
        showProblem($('signin-problem'), error.action?.href ? error : { ...error, action: { label: '前往登入', href: '/setup' } });
        announce('請先登入 Pimo。');
      }
    }
    throw error;
  }
}

function listRow(name) {
  const row = node('div', undefined, 'module-row');
  row.append(node('dt', name), node('dd', '尚未開放'));
  return row;
}
for (const service of services) $('service-list').append(listRow(service));
for (const nav of [$('rail-nav'), $('bottom-nav')]) nav.prepend($('nav-items').content.cloneNode(true));
for (const link of $('rail-nav').querySelectorAll('a')) link.title=link.textContent.trim();
function rail(collapsed) {
  document.body.classList.toggle('rail-collapsed',collapsed);
  const toggle=$('rail-toggle');
  toggle.title=collapsed?'展開導覽':'收合導覽';
  toggle.setAttribute('aria-label',toggle.title);
  toggle.setAttribute('aria-expanded',String(!collapsed));
}
let collapsed=false;
try { collapsed=localStorage.getItem('pimo.rail.collapsed')==='true'; } catch {}
rail(collapsed);
const railToggle=$('rail-toggle');
railToggle.onpointerdown=event=>{
  if(!event.isPrimary || event.button!==0) return;
  railToggle.classList.add('pointer-focus','pressed');
  railToggle.setPointerCapture(event.pointerId);
};
railToggle.onpointerup=railToggle.onpointercancel=railToggle.onlostpointercapture=()=>{
  railToggle.classList.remove('pressed');
};
railToggle.onkeydown=railToggle.onblur=()=>railToggle.classList.remove('pointer-focus');
railToggle.onclick=()=>{
  collapsed=!collapsed;
  rail(collapsed);
  try { localStorage.setItem('pimo.rail.collapsed',String(collapsed)); } catch {}
};
$('rail-nav').insertBefore($('rail-nav').querySelector('.approval-bell'), $('rail-nav').querySelector('[href="#connections"]'));
for (const bell of document.querySelectorAll('.approval-bell')) bell.onclick = () => { location.hash = '#approvals'; };
const updateModules = setupCatalog(announce);

function showRoute(focus) {
  if (location.hash === '#play') history.replaceState(history.state, '', '#life');
  const hash = /^#agents\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(location.hash) ? 'agents' : location.hash.slice(1);
  route = Object.hasOwn(labels, hash) ? hash : 'today';
  if (route !== 'food' && $('food-sheet').open) $('food-sheet').close();
  if (route !== 'exercise') requestedExercise = null;
  if (route !== 'ledger' && $('ledger-sheet').open) closeExpense();
  if (route !== 'ledger' && $('import-sheet').open) closeImport();
  if (route !== 'connections') leavePhones();
  else if (current && !signedOut) openPhones();
  const catalog = ['life', 'work', 'data'].includes(route);
  const view = $(catalog ? 'catalog' : route);
  for (const panel of document.querySelectorAll('[data-view]')) panel.hidden = panel !== view;
  const tab = moduleRoutes.find(app => app.id === route)?.tab ?? route;
  for (const a of document.querySelectorAll('nav a, .phone-shell a, .tools a')) {
    if (a.hash === '#' + tab) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  if (catalog) text($('catalog-title'), labels[route]);
  updateModules(catalog ? route : null, current?.modules);
  if (route === 'activity' && current) updateActivity();
  if (focus && route==='literature' && !signedOut && !document.hidden) pages.get(route)?.check();
  if (focus && (['today','connections','activity','approvals'].includes(route) || moduleRoutes.some(app => app.id === route))) void refresh(true);
  document.querySelector('.quick-dock').hidden = route !== 'today';
  document.title = labels[route] + ' | Pimo';
  if (focus && current && !signedOut) {
    $('main').scrollTop = 0;
    view.querySelector('h1').focus({ preventScroll: true });
    announce(labels[route]);
  }
}
window.addEventListener('hashchange', () => showRoute(true));
$('skip').onclick = event => { event.preventDefault(); $('main').focus(); };
showRoute(false);

function updateDateAndSystem(now) {
  const today = taipeiDay.format(now);
  $('date').dateTime = today;
  text($('date'), date.format(now));
  text($('weekday'), weekday.format(now));
  const { version, releaseSha, resticConfigured, modules } = current.system;
  text($('version'), releaseSha ? version + ' · ' + releaseSha.slice(0, 8) : version);
  const backup = resticConfigured ? '已設定' : '未設定';
  text($('backup'), backup);
  text($('service-list').lastChild.lastChild, backup);
  text($('modules-total'), modules + ' 個');
}

function updateActivity() {
  if (route !== 'activity') return;
  if (firstVisibleSeq == null && current.first.length) {
    firstVisibleSeq = current.first.at(-1).seq;
    hasEarlier = current.first.length === 100 && firstVisibleSeq > 1;
  }
  const list = $('activity-list');
  const rows = [...events.values()].filter(e => e.seq >= firstVisibleSeq).sort((a, b) => b.seq - a.seq);
  for (const [index, e] of rows.entries()) {
    if (list.children[index]?.dataset.seq === String(e.seq)) continue;
    const item = node('li', undefined, 'activity-row');
    item.dataset.seq = e.seq;
    const time = node('time', timestamp.format(e.time));
    time.dateTime = new Date(e.time).toISOString();
    const transition = e.transition.split(' → ').map(state => states.get(state) || state).join(' → ');
    const meta = node('p', undefined, 'meta');
    meta.append(time, node('span', ' · ' + actorName(e.actor) + ' · ' + transition));
    item.append(node('strong', e.summary || e.action), meta);
    list.insertBefore(item, list.children[index] || null);
  }
  $('empty-activity').hidden = Boolean(rows.length);
  $('older').hidden = !hasEarlier;
}

function retainRow(row) {
  return row.contains(document.activeElement) || row.querySelector('details').open;
}
async function clearApprovals() {
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    const previous = await registration?.getNotifications?.({tag:'approvals'});
    for (const notification of previous ?? []) notification.close();
  } catch {}
}

function updateApprovals() {
  const approvals = current.approvals;
  const count = current.system.pendingApprovals;
  if (count === 0) void clearApprovals();
  for (const bell of document.querySelectorAll('.approval-bell')) {
    bell.setAttribute('aria-label', count ? '待核可，' + count + ' 項' : '待核可，沒有項目');
    if (bell.closest('#rail-nav')) bell.title=bell.getAttribute('aria-label');
    const badge = bell.querySelector('.approval-badge');
    badge.hidden = !count;
    text(badge, count > 99 ? '99+' : String(count));
  }
  $('approval-count').hidden = count === 0;
  text($('approval-count'), count + ' 項');
  text($('next-link'), count ? count + ' 項待核可' : '查看核可清單');
  text($('next-empty'), current.quick?.todos.find(row => row.done_at === null)?.label ?? '目前沒有待處理的事。');
  $('next-empty').hidden = count > 0;
  $('next-link').hidden = count === 0 && document.activeElement !== $('next-link');
  const active = new Set(approvals.map(a => a.id));
  for (const [id, li] of approvalNodes) {
    if (active.has(id)) continue;
    if (retainRow(li)) {
      li.dataset.state = 'finished';
      const note = li.querySelector('.countdown');
      note.hidden = false;
      text(note, '已離開待核可清單。');
    } else {
      li.remove();
      approvalNodes.delete(id);
    }
  }
  for (const a of [...approvals].reverse()) {
    let li = approvalNodes.get(a.id);
    if (!li) {
      li = $('approval-template').content.firstElementChild.cloneNode(true);
      li.dataset.id = a.id;
      $('approval-list').prepend(li);
      approvalNodes.set(a.id, li);
    }
    li.dataset.state = a.state;
    li.dataset.due = a.due;
    const isDeployment = a.name === 'system.deploy.activate';
    const name = isDeployment ? '上線新版本' : a.summary;
    text(li.querySelector('[data-decision="approve"]'), isDeployment ? '核可上線' : '核可');
    const values = { name, actor: '提出者：' + actorName(a.actor), preview: a.summary, summary: a.summary, input: JSON.stringify(a.input, null, 2), payloadHash: a.payloadHash };
    for (const field of li.querySelectorAll('[data-field]')) {
      text(field, values[field.dataset.field]);
      if (field.dataset.field === 'preview') field.hidden = name === a.summary;
    }
    const note = li.querySelector('.countdown');
    note.hidden = a.state !== 'scheduled' && !a.reason;
    if (a.reason) text(note, a.reason);
  }
  $('empty-approvals').hidden = approvalNodes.size > 0;
  tick();
}
function tick() {
  for (const li of approvalNodes.values()) {
    const state = li.dataset.state;
    const seconds = Math.max(0, Math.ceil((Number(li.dataset.due) - Date.now()) / 1000));
    if (state === 'scheduled') text(li.querySelector('.countdown'), seconds ? seconds + ' 秒後執行' : '等候執行');
    for (const button of li.querySelectorAll('button')) {
      const relevant = state === (button.dataset.decision === 'cancel' ? 'scheduled' : 'pending');
      button.hidden = !relevant && button !== document.activeElement;
      button.setAttribute('aria-disabled', String(!relevant || !seconds || busy));
      button.disabled = busy;
    }
  }
}

$('gemma-form').onsubmit=event=>{
  event.preventDefault();
  command(async()=>{
    const key=$('gemma-key').value.trim();
    await api('/api/food/connection',{model:$('gemma-model').value,...(key && {key})});
    $('gemma-key').value='';
  });
};

let exerciseFailed = false;
$('ec-form').onsubmit = event=>{
  event.preventDefault();
  command(async()=>{
    const token = $('ec-token').value.trim();
    $('ec-token').value = '';
    await api('/api/exercise/connection',{token});
    try { await api('/api/read/exercise.library'); exerciseFailed = false; }
    catch { exerciseFailed = true; }
  });
};
$('ec-disconnect').onclick = ()=>command(()=>api('/api/exercise/connection',{token:null}));
$('ec-test').onclick = ()=>command(async()=>{
  try { await api('/api/read/exercise.library'); exerciseFailed = false; }
  catch { exerciseFailed = true; }
});

function updateGrants(grants) {
  const list = $('grant-list');
  text($('grants-empty'), '目前沒有自動執行授權。');
  $('grants-empty').hidden = grants.length > 0;
  const remaining = new Map([...list.children].map(li => [li.dataset.id, li]));
  for (const { enabled, created, ...spec } of grants) {
    let li = remaining.get(spec.id);
    if (!li) {
      li = node('li');
      li.dataset.id = spec.id;
      li.append(node('strong'), node('p', '', 'meta'), node('button', '', 'button'));
      list.append(li);
    }
    remaining.delete(spec.id);
    const [purpose, details, button] = li.children;
    text(purpose, spec.purpose);
    text(details, [enabled ? '已啟用' : '已停用', spec.actor, spec.actions.join('、'), spec.destination,
      '建立於 ' + timestamp.format(created)].join(' · '));
    const label = enabled ? '停用' : '申請重新啟用';
    text(button, label);
    button.setAttribute('aria-label', label + '：' + spec.purpose);
    button.onclick = () => command(async () => {
      if (enabled) {
        await retryableAction('system.grant.disable', { id: spec.id });
        announce('授權已停用。');
      } else {
        await api('/api/actions', { name: 'system.grant.enable', input: spec });
        location.hash = '#approvals';
        announce('已送出重新啟用申請。');
      }
    });
  }
  for (const li of remaining.values()) li.remove();
}

function updatePushDevices(devices) {
  const list = $('push-list');
  text($('push-empty'), '目前沒有推播裝置。');
  $('push-empty').hidden = devices.length > 0;
  const remaining = new Map([...list.children].map(li => [li.dataset.id, li]));
  for (const device of devices) {
    let li = remaining.get(device.id);
    if (!li) {
      li = node('li');
      li.dataset.id = device.id;
      li.append(node('strong'), node('p', '', 'meta'), node('button', '移除', 'button'));
      list.append(li);
    }
    remaining.delete(device.id);
    const [label, detail, button] = li.children;
    text(label, device.label);
    text(detail, ['建立於 ' + timestamp.format(device.created),
      device.last_ok ? '最近送達推播服務 ' + timestamp.format(device.last_ok) : '尚無成功紀錄',
      device.last_error && '最近錯誤 ' + device.last_error].filter(Boolean).join(' · '));
    button.setAttribute('aria-label', '移除提醒裝置：' + device.label);
    button.onclick = () => command(async () => {
      await api('/api/push/remove', { id: device.id });
      announce('已移除提醒裝置。');
    });
  }
  for (const li of remaining.values()) li.remove();
}

async function readLedger(read, month) {
  try { return await read('/api/read/finance.month?month=' + month, true); }
  catch (error) {
    if (error.code !== 'bank_locked') throw error;
    return await read('/api/read/quick.month?month=' + month) ?? { bankLocked: true };
  }
}

async function homeExercisePlan() {
  try {
    if (!(await api('/api/exercise/connection')).connected) return [];
    const { readTodayPlan } = await import('./exercise.page.js');
    return (await readTodayPlan(api)).items;
  } catch { return []; }
}

async function refresh(force = false, workoutFinished = false) {
  if (signedOut || busy || document.hidden || (refreshing && !force)) return;
  const serial = ++revision;
  refreshing = true;
  try {
    const now = Date.now();
    const listings = api('/api/modules');
    const month = ledgerMonth ?? taipeiDay.format(now).slice(0, 7);
    const readQuick = (path, onlyOnLedger = false) => listings.then(rows => {
      if ((onlyOnLedger && route !== 'ledger') || !rows.some(m => m.id === (onlyOnLedger ? 'finance' : 'quick') && m.enabled)) return null;
      return api(path).catch(error => {
        if (error.code === 'action_disabled' || (onlyOnLedger && route !== 'ledger')) return null;
        throw error;
      });
    });
    const [system, modules, approvals, audit, quick, ledger, grants, devices] = await Promise.all([
      api('/api/system/status'), listings, api('/api/approvals?deploymentResults=1'), route === 'activity' ? recentAudit(api, events, firstVisibleSeq) : null,
      readQuick('/api/read/quick.today'), route === 'ledger' ? readLedger(readQuick, month) : null,
      route === 'connections' ? api('/api/read/system.grant.list') : null, route === 'connections' ? api('/api/push/devices') : null
    ]);
    const showExerciseTodos = route === 'today' || workoutFinished;
    const [homeFood, exerciseTodos] = await Promise.all([
      route === 'today' && modules.some(m => m.id === 'food' && m.enabled)
        ? api('/api/read/food.day?date='+taipeiDay.format(now)) : null,
      showExerciseTodos && modules.some(m => m.id === 'exercise' && m.enabled) ? homeExercisePlan() : []
    ]);
    const entry = moduleRoutes.find(app => app.id === route && app.page);
    if (entry) {
      if (!pages.has(entry.id)) {
        const { setup } = await import('./' + entry.id + '.page.js');
        if (serial !== revision || entry.id !== route) return;
        pages.set(entry.id, setup({ $, api, command, action: retryableAction, undoAction, announce, stepUp, workoutFinished: () => refresh(true, true) }));
        if (entry.id==='literature' && !signedOut && !document.hidden) pages.get(entry.id).check();
      }
      const page = pages.get(entry.id);
      const data = modules.some(m => m.id === entry.module && m.enabled) ? await page.read() : null;
      if (serial === revision && route === entry.id) {
        page.render(data);
        if (entry.id === 'exercise' && requestedExercise) {
          const row = data?.plan?.items.find(item => item.exerciseId === requestedExercise);
          requestedExercise = null;
          if (row) page.startPlan(row);
        }
      }
    }
    if (serial !== revision) return;
    if (grants) {
      updateGrants(grants);
      const food=await api('/api/food/connection');
      $('gemma-status').textContent=food.connected?'已設定金鑰':'尚未設定金鑰';
      if (!$('gemma-form').contains(document.activeElement)) $('gemma-model').value=food.model;
      $('gemma-grant').hidden=food.enabled || !food.connected;
      $('gemma-grant').onclick=()=>command(async()=>{
        await api('/api/actions',{name:'system.grant.enable',input:food.grant});location.hash='#approvals';
      });
      const ec = await api('/api/exercise/connection');
      $('ec-status').textContent = !ec.configured ? '尚未設定運動紀錄服務。' : ec.connected ? (exerciseFailed ? '連線失敗' : '已連線') : '未連線';
      $('ec-form').hidden = !ec.configured;
      $('ec-test').disabled = $('ec-disconnect').disabled = !ec.connected;
      $('ec-grant').hidden = !ec.connected || grants.some(g=>g.id === ec.grant.id);
      $('ec-grant').onclick = ()=>command(async()=>{await api('/api/actions',{name:'system.grant.enable',input:ec.grant});location.hash='#approvals';});
    }
    if (devices) updatePushDevices(devices);
    $('deployment-link').hidden = !system.deploymentConfigured;
    current = { system, modules, approvals, quick, first: audit?.first ?? [] };
    for (const event of audit?.rows ?? []) events.set(event.seq, event);
    updateDateAndSystem(now);
    if(route==='today')text($('home-food-score'),homeFood ? (homeFood.average===null?'尚無評分':homeFood.average+' 分')+' · '+homeFood.meals.length+' 餐' : '尚未開放');
    updateQuick(quick, showExerciseTodos ? exerciseTodos : null);
    if (route === 'ledger') updateLedger(ledger, now);
    if (!$('catalog').hidden) updateModules(route, modules);
    updateApprovals();
    updateActivity();
    lastUpdate = Date.now();
    const problem = $('refresh-problem');
    if (!problem.hidden && (problem.contains(document.activeElement) || problem.querySelector('details[open]'))) {
      text(problem.querySelector('.stale'), '已恢復更新：' + timestamp.format(lastUpdate));
      problem.querySelector('.stale').hidden = false;
    } else problem.hidden = true;
    document.body.dataset.session = 'owner';
    $('loading').hidden = true;
    $('workspace').hidden = false;
    if (route === 'connections') openPhones();
  } catch (error) {
    if (serial !== revision || signedOut) return;
    $('loading').hidden = true;
    showProblem($('refresh-problem'), error, lastUpdate ? '最後更新：' + timestamp.format(lastUpdate) + '（台北時間）' : '');
    announce('資料更新失敗。');
  } finally {
    if (serial === revision) refreshing = false;
  }
}

async function command(run) {
  if (busy || signedOut) return;
  busy = true;
  revision++;
  refreshing = false;
  tick();
  $('older').disabled = $('logout').disabled = $('add-phone').disabled = true;
  $('command-problem').hidden = true;
  try { await run(); }
  catch (error) {
    if (!signedOut) {
      const dialog = document.querySelector('dialog[open]');
      const problem = dialog?.querySelector('.problem') ?? $('command-problem');
      if (error.code === 'bank_locked') {
        problem.hidden = true;
        const notice = dialog?.querySelector('.bank-notice') ?? $('ledger-bank');
        notice.hidden = false;
        notice.querySelector('button').focus();
        announce('銀行紀錄已鎖定。');
      } else {
        showProblem(problem, browserProblem(error));
        problem.focus();
        announce('操作未完成。');
      }
    }
  } finally {
    busy = false;
    $('older').disabled = $('logout').disabled = $('add-phone').disabled = false;
    tick();
    await refresh(true);
  }
}

const phone = matchMedia('(max-width: 1023px)');
const entryText = $('entry-text');
const categories = { expense: '花費', food: '飲食', todo: '待辦' };
const numbers = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 3 });
const signedNumbers = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 3, signDisplay: 'exceptZero' });
const retryKeys = new Map();
let feedback;

function placeEntry() {
  const box = $('quick-box');
  const slot = $(phone.matches ? 'quick-dock' : 'quick-slot');
  if (slot === box.parentNode) return;
  const focused = document.activeElement;
  if (slot.moveBefore) slot.moveBefore(box, null);
  else {
    slot.append(box);
    if (box.contains(focused)) focused.focus({ preventScroll: true });
  }
}
placeEntry();
phone.addEventListener('change', placeEntry);
function collapseFeedback() {
  if (!phone.matches || $('quick-feedback').hidden) return;
  if ($('quick-feedback').contains(document.activeElement)) entryText.focus({ preventScroll: true });
  $('quick-feedback').hidden = true;
}
$('main').addEventListener('scroll', collapseFeedback, { passive: true });
entryText.oninput = () => { entryText.setCustomValidity(''); collapseFeedback(); };

function signedMoney(amount, direction) {
  return signedNumbers.format(direction === 'out' ? '-' + amount : amount);
}
function quantity(kind, decimal) {
  if (kind === 'expense') return signedMoney(decimal, 'out');
  return numbers.format(decimal) + ' kcal';
}
function entryValue(row) {
  if (row.kind === 'todo') return row.label;
  const milli = String(row.amount_milli).padStart(4, '0');
  return quantity(row.kind, milli.slice(0, -3) + '.' + milli.slice(-3));
}
function showFeedback(message, actionId, entry) {
  feedback = { actionId, entry };
  text($('quick-message'), message);
  for (const button of $('quick-feedback').querySelectorAll('[data-kind]')) {
    button.hidden = !entry;
    button.disabled = !!entry && entry.amount_milli === null && button.dataset.kind !== 'todo';
    button.setAttribute('aria-pressed', String(button.dataset.kind === entry?.kind));
  }
  $('undo-entry').hidden = !actionId;
  $('quick-feedback').hidden = false;
  announce(message);
}
function interpretation(row) { return categories[row.kind] + '・' + entryValue(row); }

async function action(name, input, key) {
  const body = { name, input };
  const receipt = key ? await api(new Request('/api/actions', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(body) })) :
    await api('/api/actions', body);
  if (receipt.state !== 'succeeded') throw receipt.failure ?? { what: '這筆操作尚未完成。', impact: '畫面尚未確認結果。',
    data: '已保留你輸入的內容。', fix: '請先查看活動紀錄，再試一次。', technical: { code: receipt.state, requestId: receipt.id } };
  return receipt;
}

async function retryableAction(name, input) {
  const draft = JSON.stringify([name, input]);
  if (!retryKeys.has(draft)) retryKeys.set(draft, crypto.randomUUID());
  const receipt = await action(name, input, retryKeys.get(draft));
  retryKeys.delete(draft);
  return receipt;
}

async function undoAction(id) {
  const receipt = await api('/api/actions/' + encodeURIComponent(id) + '/undo', {});
  if (receipt.failure) throw receipt.failure;
}

$('quick-entry').onsubmit = event => {
  event.preventDefault();
  const value = entryText.value.trim();
  if (!value) {
    entryText.setCustomValidity('請先輸入一筆記錄。');
    entryText.reportValidity();
    return;
  }
  void command(async () => {
    entryText.readOnly = true;
    try {
      const { result, id } = await retryableAction('quick.add', { text: value });
      entryText.value = '';
      entryText.focus({ preventScroll: true });
      if (Array.isArray(result)) showFeedback('已記下 ' + result.length + ' 筆：' + result.map(interpretation).join('、'), id);
      else showFeedback('已記下' + interpretation(result), id, result);
    } finally { entryText.readOnly = false; }
  });
};
$('quick-feedback').onclick = event => {
  const button = event.target.closest('button');
  if (!button || !feedback?.actionId) return;
  const { actionId, entry } = feedback;
  if (button === $('undo-entry')) {
    void command(async () => {
      await undoAction(actionId);
      entryText.focus({ preventScroll: true });
      showFeedback('已復原。');
    });
  } else if (entry && button.dataset.kind !== entry.kind) {
    void command(async () => {
      const { result } = await action('quick.reclassify', { id: entry.id, kind: button.dataset.kind });
      showFeedback('已改為' + interpretation(result), actionId, result);
    });
  }
};

function entryRow(row) {
  const li = node('li', undefined, row.kind === 'todo' ? 'todo-row' : 'detail-row');
  const label = node('span', undefined, 'entry-label');
  if (row.kind === 'todo') {
    const check = node('input');
    check.type = 'checkbox';
    check.onchange = () => {
      const done = check.checked;
      if (busy || li.hasAttribute('data-stale')) { check.checked = !done; return; }
      void command(async () => {
        try { await action('quick.set-done', { id: row.id, done }); }
        catch (error) { check.checked = !done; throw error; }
        announce(done ? '待辦已完成。' : '待辦已改為未完成。');
      });
    };
    const target = node('label');
    target.append(check, label);
    li.append(target);
  } else li.append(label, node('span', undefined, 'figure'));
  const remove = $('remove-entry').content.firstElementChild.cloneNode(true);
  remove.onclick = () => {
    if (!li.hasAttribute('data-stale')) void command(async () => {
      const { id } = await action('quick.remove', { id: row.id });
      showFeedback('已刪除「' + label.textContent + '」。', id);
      $('undo-entry').focus({ preventScroll: true });
    });
  };
  li.append(remove);
  return li;
}

function paintEntry(li, row) {
  text(li.querySelector('.entry-label'), row.label);
  li.lastChild.setAttribute('aria-label', '刪除「' + row.label + '」');
  li.lastChild.hidden = !!row.bank;
  if (row.kind === 'todo') li.querySelector('input').checked = row.done_at !== null;
  else text(li.querySelector('.figure'), entryValue(row));
}
function updateRows(list, rows, create = entryRow, paint = paintEntry, key = 'id') {
  const existing = new Map(Array.from(list.children, li => [li.dataset.id, li]));
  let preceding = null;
  for (const row of rows) {
    const li = existing.get(row[key]) ?? create(row);
    li.dataset.id = row[key];
    existing.delete(row[key]);
    delete li.dataset.stale;
    const next = preceding ? preceding.nextElementSibling : list.firstElementChild;
    if (li !== next) {
      if (li.parentNode && list.moveBefore) list.moveBefore(li, next);
      else {
        const focused = document.activeElement;
        list.insertBefore(li, next);
        if (li.contains(focused)) focused.focus({ preventScroll: true });
      }
    }
    preceding = li;
    paint(li, row);
  }
  for (const li of existing.values()) {
    if (li.contains(document.activeElement)) {
      li.dataset.stale = '';
      li.onfocusout = () => queueMicrotask(() => {
        if (li.hasAttribute('data-stale') && !li.contains(document.activeElement)) li.remove();
      });
    } else li.remove();
  }
}
function exerciseTodo(row) {
  const li = node('li', undefined, 'todo-row');
  const link = node('a');
  link.href = '#exercise';
  link.onclick = () => { requestedExercise = row.exerciseId; };
  link.append(node('span'), node('small', undefined, 'meta'));
  li.append(link);
  return li;
}
function paintExerciseTodo(li, row) {
  const link = li.firstChild;
  link.classList.toggle('meta', !!row.completed);
  text(link.firstChild, (row.completed ? '✓ ' : '') + row.exerciseName);
  text(link.lastChild, row.reminderEnabled ? row.reminderTime + ' 提醒' : '');
  link.lastChild.hidden = !row.reminderEnabled;
}
function updateQuick(quick, exerciseTodos) {
  $('today-bank').hidden = !quick?.bankLocked;
  $('quick-entry').hidden = !quick;
  $('quick-unavailable').hidden = !!quick;
  const todos = quick?.todos ?? [];
  updateRows($('todo-list'), todos);
  text($('todo-empty'), quick ? '目前沒有待辦。' : '尚未開放');
  const exercises = $('todo-exercise');
  if (exerciseTodos) updateRows(exercises, exerciseTodos, exerciseTodo, paintExerciseTodo, 'exerciseId');
  $('todo-empty').hidden = todos.length > 0 || !!exercises.querySelector('li:not([data-stale])');
  for (const kind of ['expense', 'food']) {
    text($(kind + '-total'), quick?.totals[kind] != null ? quantity(kind, quick.totals[kind]) : '尚未開放');
    updateRows($(kind + '-lines'), quick?.lines[kind] ?? []);
  }
}

const expenseSheet = $('ledger-sheet');
const expenseForm = $('expense-form');
const monthDay = timeFormat({ month: 'numeric', day: 'numeric' }, 'en-US');
const ledgerWeekday = timeFormat({ weekday: 'short' }, 'en-US');
const ledgerTime = timeFormat({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function ledgerDate(day, withYear = false) {
  return (withYear ? day.slice(0, 4) + '/' : '') + monthDay.format(Date.parse(day));
}

function monthTitle(month) {
  const [year, number] = month.split('-');
  return year + '/' + Number(number);
}

for (const [id, field] of [['ledger-prev', 'previous'], ['ledger-next', 'next']]) {
  $(id).onclick = () => {
    if (busy || !ledgerReceipt?.[field]) return;
    ledgerMonth = ledgerReceipt[field];
    void refresh(true);
  };
}

function ledgerMessage(message, undo) {
  ledgerUndo = undo;
  text($('ledger-feedback').firstElementChild, message);
  $('ledger-undo').hidden = !undo;
  $('ledger-feedback').hidden = false;
  announce(message);
}
$('ledger-undo').onclick = () => command(async () => {
  if (!ledgerUndo) return;
  await undoAction(ledgerUndo.id);
  ledgerMonth = ledgerUndo.month;
  $('ledger-add').focus({ preventScroll: true });
  ledgerMessage('已復原。');
});

function setExpenseDates(now) {
  const day = expenseForm.elements.day;
  day.min = taipeiDay.format(now - 366 * 86_400_000);
  day.max = taipeiDay.format(now);
}
let bankPreview;
const importSheet = $('import-sheet');
function resetPreview() {
  bankPreview = null;
  $('import-preview').replaceChildren();
  $('import-submit').disabled = false;
  text($('import-submit'), '預覽');
}
function closeImport() {
  importSheet.close();
  importSheet.querySelector('.bank-notice').hidden = true;
  $('import-form').reset();
  $('import-password-row').hidden = $('import-problem').hidden = true;
  resetPreview();
}
$('ledger-import').onclick = () => { if (!busy) importSheet.showModal(); };
$('import-cancel').onclick = () => { if (!busy) closeImport(); };
importSheet.oncancel = event => { event.preventDefault(); if (!busy) closeImport(); };
$('import-file').onchange = () => {
  resetPreview();
  $('import-password').value = '';
  $('import-password-row').hidden = $('import-problem').hidden = true;
};
const bankKinds = { expense: '支出', income: '收入', transfer: '轉帳' };
function paintPreview(preview) {
  const box = $('import-preview');
  box.replaceChildren();
  for (const group of preview.accounts) {
    const rowCount = group.added + group.duplicates;
    const balance = rowCount === 0 ? '沒有交易可核對。' : rowCount === 1 ? '僅一筆交易，無前筆餘額可比對。' : '逐筆餘額核對相符';
    const totals = node('p', undefined, 'figure');
    totals.append(node('span', '存入 ', 'sr-only'), signedMoney(group.incoming, 'in'), '・',
      node('span', '支出 ', 'sr-only'), signedMoney(group.outgoing, 'out'));
    box.append(node('h3', group.account), node('p', ledgerDate(group.from, true) + ' – ' + ledgerDate(group.to, true), 'meta'),
      node('p', (group.sameFile ? '相同檔案・' : '') + '新增 ' + group.added + ' 筆・重複 ' + group.duplicates + ' 筆'),
      totals,
      node('p', group.failures.length ? '餘額未相符：第 ' + group.failures.join('、') + ' 列。請核對原檔。' : balance));
    for (const r of group.rows) {
      const label = node('label', undefined, 'import-line'), select = node('select');
      select.dataset.ref = r.ref;
      for (const [kind, title] of Object.entries(bankKinds)) select.add(new Option(title, kind));
      select.value = r.kind;
      label.append(node('span', (r.starred ? '*' : '') + ledgerDate(r.day) + '　' + r.label + '　' +
        signedMoney(r.amount, r.direction) +
        (r.partnerAccount ? '　配對：' + r.partnerAccount : '')), select);
      box.append(label);
    }
  }
  text($('import-submit'), '匯入');
  $('import-submit').disabled = preview.accounts.some(s => s.failures.length) || !preview.accounts.some(s => s.added);
}
$('import-form').onsubmit = event => {
  event.preventDefault();
  void command(async () => {
    $('import-problem').hidden = true;
    if (bankPreview) {
      const preview = bankPreview;
      const rows = Array.from($('import-preview').querySelectorAll('select'), s => ({ ref: s.dataset.ref, kind: s.value }));
      let receipt;
      try { receipt = await retryableAction('finance.import', { token: preview.token, rows }); }
      catch (error) {
        if (error.code === 'action_conflict') {
          resetPreview();
          throw { ...error, what: '這份預覽已失效，或帳目已有變更。', fix: '請重新按預覽，核對最新明細後再匯入。' };
        }
        throw error;
      }
      const { id, result } = receipt;
      const month = ledgerMonth;
      ledgerMonth = preview.accounts.flatMap(s => s.rows.map(r => r.day.slice(0, 7))).sort().at(-1) ?? month;
      closeImport();
      ledgerMessage('已匯入 ' + result.inserted + ' 筆交易。', { id, month, bank: true });
      if (route === 'ledger' && !signedOut) $('ledger-undo').focus();
      return;
    }
    const file = $('import-file').files[0], form = new FormData();
    form.set('file', file);
    if (!$('import-password-row').hidden) form.set('password', $('import-password').value);
    const response = await fetch('/api/finance/preview', { method: 'POST', body: form });
    const data = await response.json();
    if (!importSheet.open || file !== $('import-file').files[0]) return;
    if (!response.ok && data.code === 'bank_locked') throw data;
    $('import-password').value = '';
    if (!response.ok) {
      if (['statement_password_required', 'statement_password'].includes(data.code)) {
        $('import-password-row').hidden = false;
        $('import-password').focus();
        if (data.code === 'statement_password_required') return;
      }
      throw data;
    }
    $('import-password-row').hidden = true;
    bankPreview = data;
    paintPreview(data);
  });
};
function openExpense(opener) {
  if (busy || opener.closest('[data-stale]')) return;
  const entry = opener.closest('li')?.expense;
  expenseOpener = opener;
  const fields = expenseForm.elements;
  setExpenseDates(Date.now());
  fields.day.value = entry ? opener.closest('section').dataset.id : fields.day.max;
  fields.label.value = entry?.label ?? '';
  fields.label.maxLength = entry?.account ? 180 : 60;
  fields.amount.value = entry?.amount ?? '';
  fields.day.disabled = fields.amount.disabled = !!entry?.account;
  fields.kind.disabled = $('bank-kind').hidden = !entry?.account;
  fields.kind.value = entry?.kind ?? 'expense';
  text($('expense-title'), entry?.account ? '修改交易' : entry ? '修改花費' : '記一筆');
  $('expense-delete').hidden = !entry || !!entry.account;
  $('expense-problem').hidden = true;
  expenseSheet.showModal();
}

function closeExpense() {
  expenseSheet.close();
  expenseSheet.querySelector('.bank-notice').hidden = true;
  if (route === 'ledger' && !signedOut) {
    const fallback = ledgerReceipt ? $('ledger-add') : $('ledger').querySelector('h1');
    const target = expenseOpener?.isConnected && !expenseOpener.closest('[hidden],[data-stale]') ? expenseOpener : fallback;
    target.focus({ preventScroll: true });
  }
  expenseOpener = null;
  expenseForm.reset();
}

function saveExpense(remove = false) {
  const entry = expenseOpener.closest('li')?.expense;
  const input = remove ? { kind: 'expense' } : Object.fromEntries(new FormData(expenseForm));
  if (entry) input.id = entry.id;
  void command(async () => {
    const month = ledgerReceipt?.month ?? ledgerMonth;
    const fields = expenseForm.querySelector('fieldset');
    fields.disabled = true;
    $('expense-problem').hidden = true;
    try {
      const { id } = await retryableAction(entry?.account ? 'finance.edit' : remove ? 'quick.remove' : entry ? 'quick.edit-expense' : 'quick.add-expense', input);
      if (input.day) ledgerMonth = input.day.slice(0, 7);
      if (expenseSheet.open) closeExpense();
      const verb = remove ? '已刪除' : entry ? '已修改' : '已新增';
      ledgerMessage(verb + '「' + (remove ? entry.label : input.label.trim()) + '」。', { id, month, bank: !!entry?.account });
      if (route === 'ledger') $('ledger-undo').focus();
    } finally { fields.disabled = false; }
  });
}
expenseForm.onsubmit = event => { event.preventDefault(); saveExpense(); };
expenseForm.onkeydown = event => {
  if (event.key === 'Enter' && !event.isComposing && event.target.matches('input')) {
    event.preventDefault();
    expenseForm.requestSubmit();
  }
};
expenseSheet.oncancel = event => { event.preventDefault(); if (!busy) closeExpense(); };
$('expense-cancel').onclick = closeExpense;
$('expense-delete').onclick = () => saveExpense(true);
$('ledger-add').onclick = event => openExpense(event.currentTarget);
$('ledger-days').onclick = event => {
  const button = event.target.closest('.ledger-line');
  if (button) openExpense(button);
};

function paintLedgerLine(li, line, day) {
  li.expense = line;
  const view = li.firstElementChild;
  const transfer = line.kind === 'transfer';
  const direction = transfer ? line.direction : line.kind === 'income' ? 'in' : 'out';
  const amount = signedMoney(line.amount, direction);
  text(view.querySelector('.entry-label'), line.label);
  view.classList.toggle('transfer', transfer);
  text(view.querySelector('.figure'), amount);
  const clock = view.querySelector('time');
  clock.hidden = !line.time && taipeiDay.format(line.created_at) !== day;
  text(clock, clock.hidden ? '' : line.time?.slice(0,5) ?? ledgerTime.format(line.created_at));
  clock.dateTime = line.time ? day + 'T' + line.time + '+08:00' : new Date(line.created_at).toISOString();
  const kindLabel = transfer ? (direction === 'in' ? '轉入' : '轉出') : bankKinds[line.kind ?? 'expense'];
  view.setAttribute('aria-label', '修改「' + line.label + '」 ' + kindLabel + ' ' + amount);
}

function ledgerDay() {
  const group = node('section', undefined, 'receipt-group');
  const heading = node('h3', undefined, 'day-bar');
  const sums = node('span', undefined, 'figure');
  sums.append(node('span'), node('span'));
  heading.append(node('span'), sums);
  group.append(heading, node('ul'));
  return group;
}
function paintLedgerDay(group, day) {
  const title = ledgerDate(day.day) + ' ' + ledgerWeekday.format(Date.parse(day.day)).toUpperCase();
  text(group.firstChild.firstChild, title);
  // Like most ledger apps: show income and expense apart, hide zeros; transfer-only days show none.
  const [income, expense] = group.firstChild.lastChild.children;
  for (const [el, value, word] of [[income, day.income ?? '0', '收入'], [expense, day.total, '支出']]) {
    el.hidden = !Number(value);
    text(el, el.hidden ? '' : word + ' ' + numbers.format(value));
  }
  updateRows(group.lastChild, day.lines, () => $('ledger-line').content.firstElementChild.cloneNode(true),
    (li, line) => paintLedgerLine(li, line, day.day));
}

function ledgerStats(receipt, today) {
  const end = new Date(receipt.month + '-01T00:00:00Z');
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const count = end.getUTCDate();
  const elapsed = BigInt(today.startsWith(receipt.month) ? today.slice(-2) : count);
  const milli = decimal => {
    const [whole, fraction = ''] = decimal.split('.');
    return BigInt(whole + fraction.padEnd(3, '0'));
  };
  const total = milli(receipt.total);
  const amounts = Array(count).fill(0n);
  for (const { day, total } of receipt.days) amounts[Number(day.slice(-2)) - 1] = milli(total);
  const peak = amounts.reduce((max, value) => value > max ? value : max, 0n);
  const average = (total + elapsed * 500n) / (elapsed * 1000n);
  return { amounts, peak, average, averageHeight: peak ? Number(8000n * total / (elapsed * peak)) / 100 : 0 };
}

function paintLedgerChart(receipt, today) {
  const { amounts, peak, average, averageHeight } = ledgerStats(receipt, today);
  text($('ledger-average'), '日均 ' + signedMoney(average, 'out'));
  const chart = $('ledger-chart');
  chart.toggleAttribute('hidden', !peak);
  if (!peak) return;
  const plot = chart.firstElementChild;
  const percent = slots => 100 * slots / amounts.length + '%';
  const bars = document.createDocumentFragment();
  function bar(index, height, className) {
    const rect = document.createElementNS(chart.namespaceURI, 'rect');
    rect.setAttribute('x', percent(index + .3));
    rect.setAttribute('y', 80 - height);
    rect.setAttribute('width', percent(.4));
    rect.setAttribute('height', height + 2); // The plot clips the rounded bottom corners.
    rect.setAttribute('rx', 2);
    if (className) rect.setAttribute('class', className);
    bars.append(rect);
  }
  for (const [i, value] of amounts.entries()) {
    bar(i, 80, 'track');
    const day = receipt.month + '-' + String(i + 1).padStart(2, '0');
    if (value && day <= today) bar(i, Number(8000n * value / peak) / 100, day === today ? 'today-bar' : '');
  }
  plot.firstElementChild.replaceChildren(bars);
  for (const attr of ['y1', 'y2']) plot.lastElementChild.setAttribute(attr, 80 - averageHeight);
  const ticks = chart.querySelectorAll('text');
  for (const [i, day] of [1, 15, amounts.length].entries()) ticks[i].setAttribute('x', percent(day - .5));
  text(ticks[2], String(amounts.length));
  const peakDay = amounts.indexOf(peak) + 1;
  const highest = receipt.days.find(day => Number(day.day.slice(-2)) === peakDay);
  chart.setAttribute('aria-label', monthTitle(receipt.month) + ' 每日花費，最高 ' +
    ledgerDate(highest.day) + ' 支出 ' + signedMoney(highest.total, 'out'));
}
function updateLedger(receipt, now) {
  const locked = !!receipt?.bankLocked;
  const notice = $('ledger-bank');
  notice.hidden = !locked;
  if (ledgerUndo?.bank) $('ledger-feedback').hidden = locked;
  if (locked && document.activeElement.closest('li')?.expense?.account) notice.querySelector('button').focus();
  if (!receipt?.month) receipt = null;
  ledgerReceipt = receipt;
  if (expenseSheet.open) setExpenseDates(now);
  $('ledger-nav').hidden = $('ledger-book').hidden = !receipt;
  $('ledger-add').disabled = !current.modules.some(m => m.id === 'quick' && m.enabled);
  $('ledger-state').hidden = !!receipt || locked;
  if (!receipt) {
    text($('ledger-state'), '尚未開放');
    return;
  }
  ledgerMonth = receipt.month;
  const today = taipeiDay.format(now);
  text($('ledger-month'), monthTitle(receipt.month));
  text($('ledger-total'), signedMoney(receipt.total, 'out'));
  text($('ledger-income'), signedMoney(receipt.income, 'in'));
  text($('ledger-net'), signedMoney(receipt.net));
  paintLedgerChart(receipt, today);
  for (const [button, month] of [[$('ledger-prev'), receipt.previous], [$('ledger-next'), receipt.next]]) {
    button.disabled = !month;
    button.setAttribute('aria-label', month ? '查看' + monthTitle(month) : monthTitle(receipt.month) + '已是' + (button === $('ledger-next') ? '最新' : '最早') + '月份');
  }
  updateRows($('ledger-days'), receipt.days, ledgerDay, paintLedgerDay, 'day');
  $('ledger-empty').hidden = receipt.days.length > 0;
}

async function stepUp(purpose = 'step-up') {
  if (!window.PublicKeyCredential?.parseRequestOptionsFromJSON) throw {
    what: '這個瀏覽器無法驗證通行密鑰。', impact: '這次操作沒有送出。', data: '你的資料未變更。',
    fix: '請使用已登錄通行密鑰的裝置和支援的瀏覽器。', technical: { code: 'passkey_unavailable' }
  };
  const { options, challengeId } = await api(`/api/auth/${purpose}/options`, {});
  const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
  let credential;
  try { credential = await navigator.credentials.get({ publicKey }); }
  catch (error) { throw passkeyProblem(error); }
  if (!credential) throw passkeyProblem(new DOMException('', 'NotAllowedError'));
  await api(`/api/auth/${purpose}/verify`, { challengeId, response: credential.toJSON() });
}

async function bankUnlock(notice) {
  await stepUp('bank');
  const dialog = notice.closest('dialog[open]');
  if (dialog) {
    notice.hidden = dialog.querySelector('.problem').hidden = true;
    dialog.querySelector('button[type="submit"]').focus();
  } else if (notice.contains(document.activeElement)) {
    (route === 'ledger' ? $('ledger').querySelector('h1') : $('receipt-title')).focus();
  }
  announce(dialog ? '已解鎖銀行紀錄，請再次送出。' : '已解鎖銀行紀錄。');
}
for (const notice of document.querySelectorAll('.bank-notice')) {
  notice.append($('bank-notice').content.cloneNode(true));
  notice.querySelector('button').onclick = () => command(() => bankUnlock(notice));
}

function endPairing(message = '') {
  if (pairing) clearInterval(pairing.timer);
  pairing = undefined;
  const restoreFocus = $('pair-phone').contains(document.activeElement);
  $('phone-qr').replaceChildren();
  $('phone-countdown').textContent = '';
  $('pair-phone').hidden = true;
  $('add-phone').hidden = false;
  text($('phone-status'), message);
  if (restoreFocus && route === 'connections') $('add-phone').focus({ preventScroll: true });
}
function leavePhones() {
  phonePage = undefined;
  endPairing();
  $('passkeys').replaceChildren();
}

function loadPasskeys(page) {
  if (page.loading) return page.loading;
  page.loading = api('/api/auth/passkeys').then(keys => {
    if (page !== phonePage) return;
    $('passkeys').replaceChildren(...keys.map(key => {
      const item = node('li');
      item.append(node('span', '建立日期：' + timestamp.format(key.created)),
        node('span', '最近使用：' + (key.lastUsed == null ? '尚未使用' : timestamp.format(key.lastUsed))));
      return item;
    }));
    page.count = keys.length;
    page.listed = Date.now();
  }).finally(() => { page.loading = null; });
  return page.loading;
}

function openPhones() {
  if (phonePage || signedOut) return;
  const page = phonePage = { listed: 0 };
  void loadPasskeys(page).catch(error => {
    if (page === phonePage) showProblem($('command-problem'), error);
  });
}

function updatePhoneClock() {
  if (!pairing) return;
  const seconds = Math.ceil((pairing.expires - Date.now()) / 1000);
  if (seconds <= 0) { endPairing('QR code 已過期。請再按「加入手機」。'); return; }
  text($('phone-countdown'), '剩餘 ' + Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒');
}

async function pollPhone(page, active) {
  updatePhoneClock();
  if (pairing !== active || document.hidden || page.loading) return;
  try {
    await loadPasskeys(page);
    if (pairing === active && page.count > active.count) endPairing('已加入手機');
  } catch (error) {
    if (pairing === active) showProblem($('command-problem'), error);
  }
}

$('add-phone').onclick = () => command(async () => {
  const page = phonePage;
  if (!page || pairing) return;
  text($('phone-status'), '');
  try {
    await stepUp();
    if (page !== phonePage) return;
    if (Date.now() - page.listed >= 5000) await loadPasskeys(page);
    if (page !== phonePage) return;
    const expires = Date.now() + 15 * 60_000;
    const { token } = await api('/api/auth/device-token', {});
    if (page !== phonePage) return;
    $('phone-qr').replaceChildren(renderQr(location.origin + '/setup#device=' + token));
    const active = pairing = { expires, count: page.count };
    active.timer = setInterval(pollPhone, 5000, page, active);
    $('add-phone').hidden = true;
    $('pair-phone').hidden = false;
    $('cancel-phone').focus({ preventScroll: true });
    updatePhoneClock();
  } catch (error) {
    if (page !== phonePage) return;
    if (error instanceof RangeError) throw { what: error.message, impact: '無法顯示手機可掃描的連結。',
      data: '原有的通行密鑰仍可使用。', fix: '請聯絡維護人員確認站台網址的長度。', technical: { code: 'qr_capacity' } };
    throw error;
  }
});
$('cancel-phone').onclick = () => endPairing();
window.addEventListener('pagehide', leavePhones);
window.addEventListener('pageshow', () => { if (route === 'connections' && current) openPhones(); });

$('approval-list').onclick = event => {
  const button = event.target.closest('button[data-decision]');
  if (!button || button.getAttribute('aria-disabled') === 'true') return;
  const li = button.closest('li');
  const decision = button.dataset.decision;
  const path = '/api/approvals/' + encodeURIComponent(li.dataset.id) + '/' + decision;
  const payloadHash = li.querySelector('[data-field="payloadHash"]').textContent;
  void command(async () => {
    let body = {};
    if (decision === 'approve') {
      await stepUp();
      body = { payloadHash };
    }
    const updated = await api(path, body);
    if (decision !== 'cancel') current.system.pendingApprovals = Math.max(0, current.system.pendingApprovals - 1);
    if (updated.state === 'scheduled') {
      const approval = current.approvals.find(row => row.id === updated.id);
      Object.assign(approval, updated);
    } else current.approvals = current.approvals.filter(row => row.id !== updated.id);
    updateApprovals();
    announce(decision === 'approve' ? '已核可，動作已排程。' : decision === 'cancel' ? '已取消排程。' : '已拒絕請求。');
  });
};
$('older').onclick = () => command(async () => {
  const rows = await api('/api/audit?before=' + firstVisibleSeq);
  for (const row of rows) events.set(row.seq, row);
  if (rows.length) firstVisibleSeq = rows.at(-1).seq;
  hasEarlier = rows.length === 100 && firstVisibleSeq > 1;
  updateActivity();
  announce(rows.length ? '已載入更早的活動紀錄。' : '已顯示所有活動紀錄。');
});
$('logout').onclick = () => command(async () => {
  await api('/api/auth/logout', {});
  signedOut = true;
  location.assign('/setup');
});
document.addEventListener('visibilitychange', () => { updatePhoneClock(); if (!document.hidden) void refresh(true); });
setInterval(() => { updatePhoneClock(); if (!document.hidden && !signedOut) tick(); }, 1000);
setInterval(() => void refresh(), 15000);
void refresh();
