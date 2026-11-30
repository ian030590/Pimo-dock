import { node } from './problem.js';
import { taipeiDay } from './audit.js';

function setupReminder(get, api, command) {
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const homeScreen = /iPhone|iPad/.test(navigator.userAgent) && navigator.standalone === false;
  let deviceId, settings;
  const hint = message => { get('push-hint').textContent = message; };
  async function read() {
    if (homeScreen || !supported) return {};
    const [config, devices, registration] = await Promise.all([api('/api/push/settings'), api('/api/push/devices'),
      navigator.serviceWorker.getRegistration('/')]);
    const sub = await registration?.pushManager.getSubscription();
    const hash = sub && Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sub.endpoint))),
      byte => byte.toString(16).padStart(2, '0')).join('');
    return { config, id: devices.find(d => d.endpoint_hash === hash)?.id };
  }
  get('enable').onclick = () => command(async () => {
    if (await Notification.requestPermission() !== 'granted') {
      hint('請在瀏覽器的網站設定允許通知，再開啟提醒。');
      return;
    }
    await navigator.serviceWorker.register('/sw.js');
    const { pushManager } = await navigator.serviceWorker.ready;
    const key = Uint8Array.from(atob(settings.publicKey.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
    const sub = await pushManager.getSubscription() ?? await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await api('/api/push/subscribe', sub.toJSON());
    if (!settings.enabled) {
      const pending = await api('/api/approvals');
      if (!pending.some(a => a.name === 'system.grant.enable' && a.input?.id === settings.grant.id)) {
        await api('/api/actions', { name: 'system.grant.enable', input: settings.grant });
      }
      hint('請到「待核可」核准每天 06:30 提醒讀聖經。');
    } else hint('已開啟此裝置提醒。');
  });
  get('test').onclick = () => command(async () => {
    await api('/api/push/test', { id: deviceId });
    hint('請到「待核可」核准傳送此裝置的測試提醒。');
  });
  get('disable').onclick = () => command(async () => {
    await api('/api/push/remove', { id: deviceId });
    const reg = await navigator.serviceWorker.getRegistration('/');
    const sub = await reg?.pushManager.getSubscription();
    await sub?.unsubscribe();
    hint('已關閉此裝置提醒。');
  });
  function render(data) {
    settings = data.config;
    deviceId = data.id;
    const denied = supported && Notification.permission === 'denied';
    get('push-state').textContent = denied || (deviceId && !settings.enabled) ? '需要授權' : deviceId ? '已開啟於此裝置' : '未開啟';
    get('enable').hidden = !settings || denied || Boolean(deviceId && settings.enabled);
    get('test').hidden = get('disable').hidden = !deviceId;
    if (data.failed) {
      get('push-state').textContent = '狀態未知';
      hint('無法讀取提醒設定，請稍後重新整理。');
    }
    else if (homeScreen) hint('iPhone 需先加入主畫面才能收到提醒');
    else if (!supported) hint('此瀏覽器未支援推播通知。');
    else if (denied) hint('請在瀏覽器的網站設定允許通知，再開啟提醒。');
    else if (deviceId && !settings.enabled && !get('push-hint').textContent.includes('測試')) hint('請到「待核可」核准每天 06:30 提醒讀聖經。');
    else if (settings?.enabled && get('push-hint').textContent.includes('核准每天')) hint('');
  }
  return { read, render };
}

export function setup({ $, api, command, action, undoAction }) {
  const get = id => $('bible-' + id);
  const names = ['feeling', 'priority', 'lesson'];
  const form = get('editor'), picker = get('date'), reading = get('chapters');
  let selected, current, undoId;
  const today = () => taipeiDay.format(Date.now());
  const key = r => r ? [r.book,r.chapter,r.verse].join('/') : '';
  const rows = new Map(), selection = new Set();
  let dailyRef, markUndo, copyTimer;
  const picked = () => [...rows.values()].filter(row => selection.has(row));
  const sizes = [16,18,20,22,24,28];
  let size = 18, spacing = '2.0';
  try {
    const saved = JSON.parse(localStorage.getItem('bible-reading'));
    if (sizes.includes(saved?.size)) size = saved.size;
    const leading = {'1.6':'1.8', '1.9':'2.0', '2.2':'2.4'}[saved?.spacing] ?? saved?.spacing;
    if (['1.8','2.0','2.4'].includes(leading)) spacing = leading;
  } catch {}
  function preferences(save) {
    reading.className = 'size-' + size + ' spacing-' + spacing.replace('.','');
    get('size').textContent = size + ' px';
    get('leading-' + spacing.replace('.','')).checked = true;
    get('smaller').disabled = size === sizes[0];
    get('larger').disabled = size === sizes.at(-1);
    if (save) {
      try { localStorage.setItem('bible-reading',JSON.stringify({size,spacing})); } catch {}
    }
  }
  preferences(false);
  for (const [id,step] of [['smaller',-1],['larger',1]]) {
    get(id).onclick = () => { size = sizes[sizes.indexOf(size) + step]; preferences(true); };
  }
  get('spacing').onchange = event => { spacing = event.target.value; preferences(true); };
  get('more').onclick = () => { resetSelection(); get('settings').showModal(); };
  get('settings-close').onclick = () => get('settings').close();
  function reference(items) {
    const groups = new Map();
    for (const { label, ref } of items) {
      if (!groups.has(label)) groups.set(label, []);
      const ranges = groups.get(label), last = ranges.at(-1);
      if (last && last[1] + 1 === ref.verse) last[1] = ref.verse;
      else ranges.push([ref.verse,ref.verse]);
    }
    return [...groups].map(([label,ranges]) => label + ':' + ranges.map(([a,b]) => a === b ? a : a + '-' + b).join(',')).join('；');
  }
  function sheet() {
    const items = picked();
    get('sheet').hidden = !items.length;
    get('selection').textContent = reference(items);
    for (const color of ['yellow','orange','green','blue','purple','pink']) {
      get('color-' + color).ariaPressed = String(items.length > 0 && items.every(row => row.mark?.color === color));
    }
    get('unmark').hidden = !items.some(row => row.mark?.color);
    get('star').disabled = items.length !== 1;
    for (const row of rows.values()) row.el.setAttribute('aria-pressed', String(selection.has(row)));
  }
  function resetSelection(focus = false) {
    const first = picked()[0];
    selection.clear();
    get('annotation').hidden = true;
    get('actions').hidden = false;
    get('copy-state').textContent = '';
    sheet();
    if (focus) first?.el.focus({preventScroll:true});
  }
  function editNote() {
    const items = picked(), notes = new Set(items.map(row => row.mark?.note || ''));
    get('note-text').value = notes.size === 1 ? [...notes][0] : '';
    get('note-text').placeholder = notes.size > 1 ? '儲存後將取代所選經節的筆記' : '';
    get('actions').hidden = true;
    get('annotation').hidden = false;
    get('note-text').focus();
  }
  function annotate(name, change) {
    const verses = picked().map(row => row.ref);
    command(async () => {
      const receipt = await action('bible.' + name, {verses, ...change});
      resetSelection(true);
      feedback(name === 'mark' ? '已更新標記。' : '已更新經文筆記。', receipt.id, true);
    });
  }
  get('colors').onclick = event => {
    const color = event.target.closest('button')?.dataset.color;
    if (color) annotate('mark',{color});
  };
  get('unmark').onclick = () => annotate('mark',{color:null});
  get('note').onclick = editNote;
  get('annotation').onsubmit = event => { event.preventDefault(); annotate('note',{note:get('note-text').value}); };
  get('cancel').onclick = () => {
    get('annotation').hidden = true;
    get('actions').hidden = false;
    get('note').focus();
  };
  get('close').onclick = () => resetSelection(true);
  $('bible').onkeydown = event => {
    if (event.key === 'Escape' && selection.size && !$('bible').hidden) resetSelection(true);
  };
  async function copyOrShare(share) {
    const items = picked();
    const text = items.map(row => (items.length > 1 ? row.ref.verse + ' ' : '') + row.text).join('\n') + '\n' + reference(items) + ' 和合本';
    if (share && navigator.share) {
      try { await navigator.share({text}); return; }
      catch (error) { if (error.name === 'AbortError') return; }
    }
    let copied = true;
    try { await navigator.clipboard.writeText(text); }
    catch {
      const temp = node('textarea');
      get('sheet').append(temp);
      temp.value = text;
      temp.select();
      try { copied = document.execCommand('copy'); } catch { copied = false; }
      temp.remove();
      get('copy').focus();
    }
    get('copy-state').textContent = copied ? '已複製經文' : '無法複製';
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { get('copy-state').textContent = ''; }, 2500);
  }
  get('copy').onclick = () => copyOrShare(false);
  get('share').onclick = () => copyOrShare(true);
  get('star').onclick = () => {
    dailyRef = picked()[0].ref;
    quote();
    resetSelection(true);
  };
  function buildReading(day) {
    resetSelection();
    rows.clear();
    reading.replaceChildren();
    for (const c of day.chapters) {
      const label = c.name + ' ' + c.chapter, paragraph = node('p', '', 'scripture');
      const heading = node('h3',c.name + ' ');
      heading.append(node('span',String(c.chapter)));
      reading.append(heading,paragraph);
      for (const [verse,text] of c.verses) {
        const ref = {book:c.book,chapter:c.chapter,verse};
        const el = node('span','','verse'), marker = node('button','','verse-note');
        marker.append(get('note').querySelector('svg').cloneNode(true));
        const star = get('star').querySelector('svg').cloneNode(true);
        const row = {el,marker,ref,text,label};
        rows.set(key(ref),row);
        el.tabIndex = 0;
        el.setAttribute('role','button');
        // Keep the trailing icon with the final character when a verse wraps.
        const end = Array.from(text).at(-1) ?? '';
        const tail = node('span',end,'verse-tail');
        tail.append(star);
        el.append(node('sup',String(verse)),text.slice(0,text.length - end.length),tail);
        el.onclick = () => {
          get('actions').hidden = false;
          get('annotation').hidden = true;
          if (selection.has(row)) selection.delete(row);
          else if (selection.size < 200) selection.add(row);
          sheet();
          if (selection.has(row)) {
            const top = window.innerHeight - get('sheet').offsetHeight;
            const bottom = el.getBoundingClientRect().bottom;
            if (bottom > top - 12) $('main').scrollBy(0,bottom - top + 12);
          }
        };
        el.onkeydown = event => {
          if (event.key === ' ' || event.key === 'Enter') {
            event.preventDefault();
            el.click();
            if (selection.has(row)) get('close').focus({preventScroll:true});
          }
        };
        marker.setAttribute('aria-label',label + ':' + verse + ' 經文筆記');
        marker.onclick = () => { selection.clear(); selection.add(row); sheet(); editNote(); };
        const group = node('span','','verse-group');
        group.append(el,marker);
        paragraph.append(group,' ');
      }
    }
  }
  function refreshMarks(marks) {
    const byRef = new Map(marks.map(m => [key(m),m]));
    for (const [id,row] of rows) {
      row.mark = byRef.get(id);
      if (row.mark?.color) row.el.dataset.color = row.mark.color;
      else delete row.el.dataset.color;
      row.marker.hidden = !row.mark?.note;
    }
    sheet();
  }
  const reminder = setupReminder(get, api, command);
  let calendarGrant, requestedGrant;
  get('calendar-enable').onclick = () => command(async () => {
    const approvals = await api('/api/approvals');
    if (!approvals.some(a => a.name === 'system.grant.enable' && a.input?.id === calendarGrant.id)) {
      await api('/api/actions', {name:'system.grant.enable', input:calendarGrant});
    }
    requestedGrant = calendarGrant.id;
  });
  get('calendar-retry').onclick = () => command(() => api('/api/bible-calendar/retry', {}));
  function dirty() {
    return current && (names.some(k => get(k).value !== current.note[k].replace(/\r\n?/g, '\n')) ||
      key(dailyRef) !== key(current.note.ref));
  }
  const discard = () => !dirty() || confirm('放棄尚未儲存的筆記？');
  function feedback(message, id, annotation = false) {
    markUndo = annotation;
    undoId = id;
    get('feedback').hidden = false;
    get('feedback').firstElementChild.textContent = message;
    get('undo').hidden = !id;
  }
  function navigate(date) {
    if (!current) return;
    picker.value = current.date;
    if (!date || date === current.date || !discard()) return;
    command(async () => {
      get('chooser').open = false;
      selected = date === today() ? undefined : date;
      current = undefined;
      form.inert = true;
      get('feedback').hidden = true;
    });
  }
  for (const [id, days] of [['prev', -1], ['next', 1]]) {
    get(id).onclick = () => navigate(new Date(Date.parse(picker.value) + days * 86400000).toISOString().slice(0,10));
  }
  get('write').onclick = () => { get('settings').close(); get('feeling').focus(); };
  picker.onchange = () => navigate(picker.value);
  get('today').onclick = () => navigate(today());
  function quote() {
    const chosen = rows.get(key(dailyRef));
    for (const row of rows.values()) {
      row.el.classList.toggle('golden', row === chosen);
      if (row === chosen) row.el.setAttribute('aria-label', row.label + ':' + row.ref.verse + ' 金句 ' + row.text);
      else row.el.removeAttribute('aria-label');
    }
    get('quote').textContent = chosen ? chosen.label + ':' + dailyRef.verse + ' ' + chosen.text : '尚未選取';
  }
  function write(clear) {
    if (!current || (clear && !discard())) return;
    const input = { date: current.date, expectedRev: current.note.rev };
    if (!clear) {
      input.ref = dailyRef;
      for (const k of names) input[k] = get(k).value;
    }
    command(async () => {
      form.inert = true;
      try {
        const receipt = await action(clear ? 'bible.clear' : 'bible.save', input);
        current = undefined;
        selected = input.date === today() ? undefined : input.date;
        feedback(clear ? '已清除筆記。' : '已儲存筆記。', receipt.id);
        get('undo').focus();
      } finally { form.inert = false; }
    });
  }
  form.onsubmit = event => { event.preventDefault(); write(false); };
  get('clear').onclick = () => write(true);
  get('reload').onclick = () => { if (discard()) command(async () => { selected = current.date; current = undefined; }); };
  get('undo').onclick = () => {
    if (!markUndo && !discard()) return;
    command(async () => {
      await undoAction(undoId);
      if (!markUndo) current = undefined;
      feedback('已復原。');
      get('today').focus();
    });
  };
  get('export').onclick = () => command(async () => {
    const { markdown } = await api('/api/read/bible.export?date=' + picker.value);
    const link = node('a');
    link.href = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
    link.download = '讀經筆記-' + current.cycle + '.md';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  });
  return {
    async read() {
      const date = (dirty() && current.date) || selected || today();
      const [day, progress] = await Promise.all(['day', 'progress'].map(name => api('/api/read/bible.' + name + '?date=' + date)));
      const calendar = await api('/api/bible-calendar/status?day=' + date).catch(() => ({state:'無法讀取同步狀態', hint:'請重新整理。'}));
      return { day, progress, calendar, push: await reminder.read().catch(() => ({ failed: true })) };
    },
    render(data) {
      get('state').ariaBusy = 'false';
      get('state').hidden = !!data;
      get('state').textContent = data ? '' : '聖經筆記模組已停用。';
      get('work').hidden = !data;
      if (!data) return;
      const { day, progress } = data;
      const cal = data.calendar;
      calendarGrant = cal.grant;
      if (!cal.grant) requestedGrant = undefined;
      get('calendar-state').textContent = cal.state;
      get('calendar-day').textContent = cal.daily || '';
      get('calendar-hint').textContent = cal.hint || (cal.grant ? (requestedGrant === cal.grant.id ? '請到「待核可」核准同步。' :
        '開啟後，經文、金句與三項筆記會寫入指定的 Google 日曆。') : '');
      get('calendar-enable').hidden = !cal.grant;
      get('calendar-retry').hidden = !cal.failed;
      reminder.render(data.push);
      form.inert = false;
      get('progress').textContent = day.cycle ? '第 ' + day.day + ' 天 · 已完成 ' + progress.completed + ' 天 · 落後 ' + progress.behind + ' 天' : '';
      get('reload').hidden = !current || current.note.rev === day.note.rev;
      if (current?.date !== day.date || current.cycle !== day.cycle) buildReading(day);
      refreshMarks(day.marks);
      if (dirty() || (current?.date === day.date && current.note.rev === day.note.rev && current.cycle === day.cycle)) return;
      current = day;
      dailyRef = day.note.ref;
      picker.value = day.date;
      get('day').textContent = day.day ? '第 ' + day.day + ' 天' : '';
      get('prev').hidden = !day.day || day.day <= 1;
      get('next').hidden = !day.day || day.day >= 365;
      get('label').textContent = day.passage || '這天沒有讀經計畫';
      form.hidden = get('write').hidden = get('export').hidden = !day.cycle;
      for (const k of names) get(k).value = day.note[k];
      quote();
      get('reload').hidden = true;
    }
  };
}
