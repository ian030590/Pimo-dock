import { node, showProblem } from './problem.js';
import { button, markdown, replyCard, attachments, thumbnail } from './agents-chat.js';

const base = '/api/agent-chat', chats = base+'/chats';
const states = {starting:'啟動中',working:'執行中',idle:'等你輸入',waiting:'需要你回覆',ended:'已結束',failed:'啟動失敗'};
const agent = chat => chat.kind === 'claude' ? 'Claude Code' : 'Codex';
const ended = chat => ['ended','failed'].includes(chat.state);

export function setup({ $, api, command, stepUp }) {
  const el = id => $('agents-'+id);
  const stream = el('stream'), menu = el('menu'), create = el('create'), form = el('form'), dock = el('dock');
  let enabled = false, id, result, seq = 0, controller, timer, started, dockKey, listKey, steps, pending = [];
  let draft = '', terminalMenu = false;
  const url = action => chats+'/'+id+'/'+action;
  const nearBottom = () => stream.scrollHeight-stream.clientHeight-stream.scrollTop < 72;
  function bottom() { stream.scrollTop = stream.scrollHeight; el('jump').hidden = true; }
  el('jump').onclick = bottom;
  stream.onscroll = () => { if (nearBottom()) el('jump').hidden = true; };
  const cwd = form.elements.namedItem('cwd');
  function validateCwd() {
    const invalid = cwd.validity.patternMismatch || cwd.validity.valueMissing;
    el('cwd-error').hidden = !invalid;
    cwd.setAttribute('aria-invalid',String(invalid));
  }
  cwd.oninput = cwd.oninvalid = validateCwd;
  el('new').onclick = () => {
    if (!cwd.value) cwd.value = el('cwds').options[0]?.value ?? '';
    el('cwd-error').hidden = true;
    cwd.removeAttribute('aria-invalid');
    create.querySelector('.problem').hidden = true;
    create.showModal();
    grow(firstText);
  };
  el('cancel').onclick = () => create.close();
  el('close').onclick = () => menu.close();
  const attachIcon = el('attach-icon').content;
  const first = attachments(attachIcon), firstText = form.elements.namedItem('text');
  let photos = attachments(attachIcon);
  el('first-images').append(first.strip,first.error);
  el('first-input').prepend(first.attach,first.picker);
  firstText.oninput = () => { grow(firstText); first.changed(); };
  first.changed = () => { form.querySelector('.primary').disabled = !first.ready(firstText.value); };
  first.render();
  form.onsubmit = event => {
    event.preventDefault();
    const body = Object.fromEntries(new FormData(form));
    if (!first.ready(body.text)) return;
    if (first.ids().length) body.images = first.ids();
    command(async () => {
      let chat;
      form.inert = true;
      try {
        try { chat = await api(chats,body); }
        catch (error) {
          if (error.code !== 'step_up_required') throw error;
          await stepUp();
          chat = await api(chats,body);
        }
        create.close();
        form.reset();
        first.clear();
        location.hash = '#agents/'+chat.id;
      } finally { form.inert = false; }
    });
  };

  function control(action,body = {}) {
    const target = url(action);
    command(async () => {
      await api(target,body);
      if (target !== url(action)) return;
      if (action === 'archive') location.hash = '#agents';
      if (menu.open && !terminalMenu) menu.close();
    });
  }
  function send(field, optimistic) {
    const text = field.value, owner = id;
    const images = optimistic ? photos.ids() : [];
    if (optimistic ? !photos.ready(text) : !text.trim()) return;
    command(async () => {
      let item;
      if (optimistic && !images.length) {
        const follow = nearBottom();
        const bubble = node('p',text,'agent-user pending');
        item = {text,bubble};
        pending.push(item);
        stream.append(bubble);
        item.timer = setTimeout(() => removePending(item),30000);
        if (follow) bottom();
        else el('jump').hidden = false;
      }
      try {
        await api(url('messages'),{text,...(images.length && {images})});
        if (id === owner && images.length) photos.clear(images);
        if (id === owner && (optimistic ? draft : field.value) === text) {
          const current = optimistic ? dock.querySelector('.agent-compose textarea') : field;
          if (optimistic) draft = '';
          if (current) {
            current.value = '';
            current.dispatchEvent(new Event('input'));
          }
        }
      } catch (error) { if (item) removePending(item); throw error; }
    });
  }
  function removePending(item) {
    clearTimeout(item.timer);
    item.bubble.remove();
    pending = pending.filter(p => p !== item);
  }
  function terminal() {
    const area = node('div'), screen = node('pre',result.screen ?? '尚無終端畫面','agent-screen');
    const pad = node('div',undefined,'agent-pad');
    const disabled = ended(result.chat) || !result.bridge.online;
    for (const [key,label,name] of [['Up','↑','向上'],['Down','↓','向下'],['Left','←','向左'],['Right','→','向右'],['Enter','Enter','確認'],['Escape','Esc','退出'],['Tab','Tab','跳格'],...['1','2','3','y','n'].map(k => [k,k,k]),['C-c','Ctrl-C','中斷']]) {
      const b = button(label,() => control('keys',{keys:[key]}));
      b.setAttribute('aria-label',name);
      b.disabled = disabled;
      pad.append(b);
    }
    const field = node('input'), sendButton = button('送出文字',() => send(field,false));
    field.setAttribute('aria-label','終端文字');
    field.placeholder = '終端文字';
    field.maxLength = 32000;
    field.disabled = sendButton.disabled = disabled || !!result.chat.openPrompts;
    field.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) send(field,false); };
    area.append(screen,pad,field,sendButton);
    if (result.chat.openPrompts) area.append(node('small','提問期間請使用按鍵回答。'));
    return area;
  }
  function options() {
    const area = el('options'), chat = result.chat;
    el('menu-title').textContent = terminalMenu ? '終端畫面' : '更多';
    if (terminalMenu) { area.replaceChildren(terminal()); return; }
    area.replaceChildren(button('終端畫面',() => { terminalMenu = true; options(); area.querySelector('button')?.focus(); }));
    if (chat.state === 'working') area.append(button('中斷',() => control('interrupt')));
    if (ended(chat)) area.append(button('封存',() => control('archive')));
    else area.append(button('結束聊天',() => { if (confirm('結束這次聊天？')) control('stop'); }));
  }
  el('more').onclick = () => {
    terminalMenu = false;
    menu.querySelector('.problem').hidden = true;
    options();
    menu.showModal();
  };
  function grow(field) {
    field.style.height = 'auto';
    field.style.height = field.scrollHeight + 2 + 'px';
  }
  function composer(disabled) {
    const row = node('div',undefined,'agent-compose'), field = node('textarea');
    field.rows = 1;
    field.maxLength = 32000;
    field.value = draft;
    field.placeholder = '輸入訊息';
    field.setAttribute('aria-label','訊息');
    const submit = button('',() => send(field,true),true);
    submit.setAttribute('aria-label','送出');
    submit.append($('agents-send-icon').content.cloneNode(true));
    field.oninput = () => {
      draft = field.value;
      grow(field);
      submit.disabled = disabled || !photos.ready(draft);
    };
    field.onkeydown = e => {
      if (!e.isComposing && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit.click(); }
    };
    field.disabled = disabled;
    photos.disabled = disabled;
    photos.changed = () => { submit.disabled = disabled || !photos.ready(field.value); };
    photos.render();
    dock.append(photos.strip,photos.error);
    row.append(photos.attach,photos.picker,field,submit);
    dock.append(row);
    field.oninput();
  }
  function elapsed() {
    const line = dock.querySelector('.agent-elapsed');
    if (line) line.textContent = '執行中 · '+Math.max(0,Math.floor((Date.now()-started)/1000))+' 秒';
  }
  function updateDock(previous) {
    const { chat, prompts, bridge } = result;
    const active = prompts.filter(p => p.state !== 'closed');
    const prompt = active.find(p => p.state === 'open') ?? active[0];
    const key = JSON.stringify([chat.state,bridge.online,prompt?.id,prompt?.state,active.length]);
    if (key === dockKey) {
      const card = dock.querySelector('.agent-reply');
      if (card) card.disabled = !bridge.online || prompt.state === 'answering';
      return;
    }
    dockKey = key;
    dock.replaceChildren();
    const disabled = ended(chat) || !bridge.online;
    if (disabled) dock.append(node('p',ended(chat) ? states[chat.state] : '代理主機尚未連線','meta'));
    if (prompt && !ended(chat)) {
      if (previous?.id !== prompt.id) el('announce').textContent = 'Agent 需要你回覆';
      const sendAnswer = answer => command(async () => {
        card.disabled = true;
        try {
          await api(base+'/prompts/'+encodeURIComponent(prompt.id)+'/answer',{answer});
          if (card.isConnected) {
            card.disabled = true;
            el('announce').textContent = '已送出，等待 Agent…';
          }
        }
        catch (error) { card.disabled = disabled; throw error; }
      });
      const card = replyCard(prompt,sendAnswer,terminal);
      card.disabled = disabled || prompt.state === 'answering';
      if (prompt.state === 'answering') dock.append(node('p','已送出，等待 Agent…','meta'));
      if (active.length > 1) dock.append(node('small','還有 '+(active.length-1)+' 個提問'));
      dock.append(card);
    } else {
      if (previous) el('announce').textContent = '提問已關閉';
      if (chat.state === 'working') {
        dock.append(node('small',undefined,'agent-elapsed'));
        elapsed();
      }
      composer(disabled);
    }
  }
  function apply(data) {
    const follow = nearBottom(), previous = result?.prompts.find(p => p.state === 'open') ?? result?.prompts.find(p => p.state === 'answering');
    const oldState = result?.chat.state;
    if (data.chat.state === 'working' && oldState !== 'working') started = data.chat.updated;
    result = data;
    el('title').textContent = data.chat.title || '聊天';
    el('path').textContent = agent(data.chat)+' · '+data.chat.cwd;
    el('more').disabled = false;
    let changed = false;
    for (const e of data.events) {
      if (e.seq <= seq) continue;
      seq = e.seq;
      if (e.type !== 'tool') steps = null;
      let row;
      if (e.type === 'tool') {
        if (!steps) { steps = node('details'); steps.append(node('summary')); row = steps; }
        steps.append(node('p',e.summary));
        steps.firstChild.textContent = (steps.childElementCount-1)+' 個步驟';
      } else if (e.type === 'message') {
        if (e.role === 'user') {
          const match = pending.find(p => p.text === e.text);
          if (match) removePending(match);
          row = node('p',e.text,'agent-user');
          if (e.images?.length) {
            const strip = node('span',undefined,'agent-images');
            strip.append(...e.images.map(thumbnail));
            row.append(strip);
          }
        } else row = markdown(e.text);
      } else if (e.type === 'state' && e.detail) row = node('p',e.detail,'agent-caption');
      if (row) stream.insertBefore(row,pending[0]?.bubble ?? null);
      if (row || steps) changed = true;
    }
    updateDock(previous);
    if (menu.open && (oldState !== data.chat.state || menu.dataset.controls !== menuKey(data))) options();
    menu.dataset.controls = menuKey(data);
    for (const screen of $('agents').querySelectorAll('.agent-screen')) {
      const value = data.screen ?? '尚無終端畫面';
      if (screen.textContent !== value) screen.textContent = value;
    }
    if (follow) bottom();
    else if (changed) el('jump').hidden = false;
  }
  const menuKey = data => JSON.stringify([data.bridge.online,data.chat.openPrompts]);
  async function poll(signal) {
    let delay = 2000;
    while (!signal.aborted) {
      try {
        const data = await api(chats+'/'+id+'?after='+seq+'&rev='+(result?.chat.rev ?? 0)+'&wait='+(result ? 25 : 0),undefined,signal);
        if (signal.aborted) return;
        apply(data);
        el('network').textContent = '';
        el('error').hidden = true;
        delay = 2000;
      } catch (error) {
        if (signal.aborted) return;
        if (!result || error.httpStatus) showProblem(el('error'),error);
        if (error.httpStatus === 404 || error.httpStatus === 401) return;
        el('network').textContent = '重新連線中…';
        await new Promise(resolve => setTimeout(resolve,delay));
        delay = Math.min(15000,delay*2);
      }
    }
  }
  function sync() {
    const next = enabled && !$('agents').hidden && location.hash.startsWith('#agents/') ? location.hash.slice(8) : null;
    if (id !== next || document.hidden) {
      controller?.abort();
      controller = null;
      clearInterval(timer);
    }
    if (id !== next) {
      if (menu.open) menu.close();
      if (create.open) create.close();
      id = next;
      seq = 0;
      result = steps = dockKey = null;
      draft = '';
      photos = attachments(attachIcon);
      pending.forEach(removePending);
      stream.replaceChildren();
      dock.replaceChildren();
      el('announce').textContent = el('path').textContent = el('network').textContent = '';
      el('error').hidden = el('jump').hidden = el('more').disabled = true;
      el('title').textContent = '正在讀取聊天…';
      el('chat').hidden = !id;
      $('agents').classList.toggle('in-chat',!!id);
      if (id) el('title').focus({preventScroll:true});
    }
    if (!document.hidden && id && !controller) {
      controller = new AbortController();
      timer = setInterval(elapsed,1000);
      void poll(controller.signal);
    }
    if ((!enabled || $('agents').hidden) && create.open) create.close();
  }
  window.addEventListener('hashchange',sync);
  document.addEventListener('visibilitychange',sync);
  return {
    async read() {
      const [status,rows] = await Promise.all([api(base+'/status'),api(chats)]);
      return {status,rows};
    },
    render(data) {
      enabled = !!data;
      el('new').disabled = !enabled;
      sync();
      const state = el('state'), list = el('list'), banner = el('offline');
      state.textContent = !data ? 'Agents 模組已停用。' : data.rows.length ? '' : '目前沒有聊天。';
      banner.hidden = !data || data.status.bridge.online;
      if (!banner.hidden) {
        const last = data.status.bridge.lastSeen;
        banner.textContent = '代理主機尚未連線。上次連線：'+(last ? new Date(last).toLocaleString('zh-TW',{timeZone:'Asia/Taipei'}) : '尚無紀錄')+'。請檢查代理主機上的 pimo-agentd。';
      }
      const key = JSON.stringify([data?.rows,id,data?.status.recentCwds]);
      if (listKey === key) return;
      listKey = key;
      const focus = document.activeElement?.dataset.chat;
      list.replaceChildren();
      el('cwds').replaceChildren(...(data?.status.recentCwds ?? []).map(path => new Option(path,path)));
      for (const chat of data?.rows ?? []) {
        const row = button('',() => { location.hash = '#agents/'+chat.id; });
        row.className = 'agent-list-row';
        row.dataset.chat = chat.id;
        if (chat.id === id) row.setAttribute('aria-current','page');
        row.append(node(chat.openPrompts ? 'strong' : 'span',chat.title || '聊天'),node('small',agent(chat)+' · '+(chat.cwd.split('/').filter(Boolean).at(-1) || '/')),node('small',states[chat.state]));
        if (chat.openPrompts) row.append(node('span',chat.openPrompts,'approval-badge'));
        list.append(row);
        if (focus === chat.id) row.focus({preventScroll:true});
      }
    }
  };
}
