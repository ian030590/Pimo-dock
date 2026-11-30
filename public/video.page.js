import { node } from './problem.js';

export function setup({ $, api, command, action, undoAction }) {
  const editor = $('video-editor'), content = $('video-content'), search = $('video-search');
  const channel = $('video-channel'), tag = $('video-tag');
  const states = ['想看','看到一半','看完'];
  const sheet = $('video-sheet');
  let view, selectedVideo, selected, data, original, undoId;
  const target = row => ({ id: row.id, updated: row.updated });
  const values = () => Object.fromEntries(new FormData(editor));
  const button = (label, click, primary = false) => {
    const b = node('button', label, 'button' + (primary ? ' primary' : ''));
    b.type = 'button';
    b.onclick = click;
    return b;
  };
  function discard() {
    return !sheet.open || JSON.stringify(values()) === original || confirm('放棄目前編輯的內容？');
  }
  sheet.oncancel = e => { if (editor.inert || !discard()) e.preventDefault(); };

  function feedback(message, id) {
    undoId = id;
    $('video-feedback').hidden = false;
    $('video-feedback').firstElementChild.textContent = message;
    $('video-undo').hidden = !id;
    if (id) $('video-undo').focus();
  }
  function save(name, input, message, fromEditor = false) {
    if (!fromEditor && !discard()) return;
    command(async () => {
      $('video-work').inert = true;
      editor.inert = true;
      let receipt;
      try { receipt = await action('video.' + name, input); }
      finally { editor.inert = false; $('video-work').inert = false; }
      if (sheet.open) sheet.close();
      if (name === 'collection.create') selected = receipt.result?.id;
      if (name === 'create') { selectedVideo = receipt.result.id; view = '想看'; search.value = channel.value = tag.value = ''; }
      if (name === 'set-state') { view = input.state; selectedVideo = input.id; }
      feedback(message, receipt.id);
    });
  }
  $('video-undo').onclick = () => {
    if (discard()) command(async () => {
      await undoAction(undoId);
      feedback('已復原。');
      $('video-nav').querySelector('[aria-current]')?.focus();
    });
  };
  function edit(kind, row) {
    if (!discard()) return;
    editor.replaceChildren();
    const isVideo = kind === 'video', isLog = kind === 'log';
    const label = isLog ? '記錄觀看' : (row ? '編輯' : '新增') + (isVideo ? '影片' : '收藏清單');
    $('video-heading').textContent = kind === 'state' ? '更新觀看狀態' : label;
    sheet.querySelector('.problem').hidden = true;
    function field(name, title, type, value, max, required = false) {
      const l = node('label', title), input = node(type === 'textarea' ? type : 'input');
      if (type !== 'textarea') input.type = type;
      input.name = name;
      input.value = value ?? '';
      input.required = required;
      if (max) input.maxLength = max;
      l.append(input);
      editor.append(l);
      return input;
    }
    if (kind === 'state') {
      const label = node('label','觀看狀態'), select = node('select');
      select.name = 'state';
      for (const state of states) select.add(new Option(state,state));
      select.value = row.state;
      label.append(select);
      editor.append(label);
      const pos = field('position','續看位置（分:秒）','text',clock(row.position));
      pos.pattern = '[0-9]+:[0-5][0-9]';
      select.onchange = () => { pos.parentElement.hidden = pos.disabled = select.value !== '看到一半'; };
      select.onchange();
    } else if (isLog) {
      editor.append(node('p', row.title));
      field('date','觀看日期（台北）','date',new Date(Date.now()+28800000).toISOString().slice(0,10),0,true);
    } else if (isVideo) {
      field('link','影片連結','url',row?.link,2048,true).pattern = '[Hh][Tt][Tt][Pp][Ss]?://.+';
      field('title','標題','text',row?.title,200,true);
      field('channel','頻道或創作者','text',row?.channel,200);
      field('duration','片長（分鐘）','number',row?.duration).min = 1;
      field('tags','標籤（以逗號分隔）','text',row?.tags.join('，'));
      const rating = field('rating','評分（1 至 5）','number',row?.rating);
      rating.min = 1;
      rating.max = 5;
    } else field('name','收藏清單名稱','text',row?.name,200,true);
    if (kind !== 'state') field('note','備註','textarea',isLog ? '' : row?.note,8000);
    const submit = node('button','儲存','button primary');
    editor.append(submit, button('取消', () => { if (discard()) sheet.close(); }));
    editor.onsubmit = event => {
      event.preventDefault();
      const f = values();
      if (isVideo) {
        f.tags = f.tags.split(/[,，]/).map(s=>s.trim()).filter(Boolean);
        f.duration = f.duration ? Number(f.duration) : null;
        f.rating = f.rating ? Number(f.rating) : null;
      }
      if (kind === 'state') {
        const [m,s] = (f.position || '').split(':');
        f.position = m ? Number(m)*60+Number(s) : null;
      }
      const name = kind === 'state' ? 'set-state' : isLog ? 'log.add' : (isVideo ? '' : 'collection.') + (row ? 'edit' : 'create');
      save(name, {...(row && target(row)), ...f}, '已儲存。', true);
    };
    original = JSON.stringify(values());
    sheet.showModal();
    editor.querySelector('input:not(:disabled),select').focus();
  }
  function clock(seconds) {
    return seconds == null ? '' : Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
  }
  function download(kind, title) {
    command(async () => {
      const {csv} = await api('/api/read/video.export?kind='+kind);
      const a = node('a');
      a.href = URL.createObjectURL(new Blob([csv], {type:'text/csv;charset=utf-8'}));
      a.download = title+'.csv';
      a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),1000);
    });
  }
  function section(title) {
    const s = node('section');
    s.append(node('h2',title));
    content.append(s);
    return s;
  }
  function entry(parent, title, detail) {
    const r = node('div', undefined, 'video-row');
    if (title) r.append(node('strong',title));
    if (detail) r.append(node('p',detail));
    parent.append(r);
    return r;
  }
  function tools(parent,...items) {
    const box = node('div',undefined,'video-tools');
    box.append(...items);
    parent.append(box);
  }
  function render() {
    if (!data) return;
    const {videos:library,logs,collections} = data;
    view ??= library[0]?.state ?? '想看';
    content.replaceChildren();
    $('video-search-wrap').hidden = !states.includes(view);
    $('video-nav').replaceChildren(...[...states,'觀看紀錄','收藏清單'].map(v=>{
      const b = button(v,()=>{ view=v; render(); $('video-nav').querySelector('[aria-current]').focus(); },v===view);
      if(v===view) b.setAttribute('aria-current','page');
      return b;
    }));
    if(states.includes(view)) {
      const list=section(view);
      list.append(button('＋ 新增影片',()=>edit('video'),true));
      const q=search.value.trim().toLowerCase();
      const rows=library.filter(t=>t.state===view && (!channel.value || t.channel===channel.value) &&
        (!tag.value || t.tags.includes(tag.value)) && [t.title,t.channel,t.note,...t.tags].some(s=>s.toLowerCase().includes(q)));
      if(!rows.length) list.append(node('p',q || tag.value || channel.value?'找不到符合的影片。':'這裡還沒有影片。'));
      const current=rows.find(t=>t.id===selectedVideo) ?? rows[0];
      for(const t of rows) {
        const b=button(t.title,()=>{ selectedVideo=t.id; render(); $('video-detail').focus(); });
        b.setAttribute('aria-pressed',String(t===current));
        entry(list,'',t.channel).prepend(b);
      }
      list.append(button('匯出影片 CSV',()=>download('videos','影片')));
      if(!current) return;
      const t=current, detail=section(t.title);
      detail.id='video-detail'; detail.tabIndex=-1;
      const r=entry(detail,t.channel,[t.state,clock(t.position),t.duration && t.duration+' 分鐘',...t.tags,t.rating && t.rating+' / 5'].filter(Boolean).join(' · '));
      if(t.note) r.append(node('p',t.note));
      const a=node('a','開啟影片連結'); a.href=t.link; a.target='_blank'; a.rel='noopener noreferrer'; r.append(a);
      tools(r,button('更新觀看狀態',()=>edit('state',t)),button('補記觀看',()=>edit('log',t)),
        button('編輯影片',()=>edit('video',t)),button('刪除影片',()=>save('delete',target(t),'已刪除影片。')));
    } else if(view==='觀看紀錄') {
      const list=section(view);
      if(!logs.length) list.append(node('p','還沒有觀看紀錄。'));
      for(const log of logs) {
        const r=entry(list,log.title,log.date);
        if(log.note) r.append(node('p',log.note));
        r.append(button('刪除紀錄',()=>save('log.delete',target(log),'已刪除觀看紀錄。')));
      }
      list.append(button('匯出紀錄 CSV',()=>download('logs',view)));
    } else {
      const list=section('我的收藏清單');
      tools(list,button('新增收藏清單',()=>edit('collection'),true),button('匯出收藏清單 CSV',()=>download('collections','收藏清單')));
      if(!collections.length) list.append(node('p','還沒有收藏清單。'));
      for(const p of collections) tools(list,button(p.name,()=>{ if(discard()) {selected=p.id; render();} }));
      const p=collections.find(p=>p.id===selected) ?? collections[0];
      if(!p) return;
      const detail=section(p.name);
      if(p.note) detail.append(node('p',p.note));
      tools(detail,button('編輯收藏清單',()=>edit('collection',p)),button('刪除收藏清單',()=>save('collection.delete',target(p),'已刪除收藏清單。')));
      const candidates=library.filter(t=>!p.videos.includes(t.id));
      if(candidates.length) {
        const l=node('label','加入影片'), select=node('select');
        for(const t of candidates) { const o=node('option',t.title+' · '+t.channel); o.value=t.id; select.append(o); }
        l.append(select);
        detail.append(l,button('加入收藏清單',()=>save('collection.add',{...target(p),video:select.value},'已加入影片。')));
      }
      if(!p.videos.length) detail.append(node('p','收藏清單還沒有影片。'));
      const byId=new Map(library.map(t=>[t.id,t]));
      p.videos.forEach((id,i)=>{
        const t=byId.get(id);
        if(!t) return;
        const r=entry(detail,(i+1)+'. '+t.title,t.channel), input={...target(p),video:id};
        if(t.link) {
          const a=node('a','開啟影片連結'); a.href=t.link; a.target='_blank'; a.rel='noopener noreferrer'; r.append(a);
        }
        const move=(label,direction,disabled)=>{
          const b=button(label,()=>save('collection.move',{...input,direction},'已調整順序。'));
          b.setAttribute('aria-label',label+'「'+t.title+'」'); b.disabled=disabled; return b;
        };
        tools(r,move('上移','up',i===0),move('下移','down',i===p.videos.length-1),
          button('移除',()=>save('collection.remove',input,'已從收藏清單移除。')));
      });
    }
  }
  search.oninput=channel.onchange=tag.onchange=render;
  function options(select, values) {
    const previous=select.value;
    const unique=[...new Set(values.filter(Boolean))].sort();
    select.replaceChildren(new Option('全部',''),...unique.map(v=>new Option(v,v)));
    if(unique.includes(previous)) select.value=previous;
  }
  return {
    async read() {
      return api('/api/read/video.home');
    },
    render(result) {
      if (data !== undefined && JSON.stringify(data) === JSON.stringify(result)) return;
      data=result;
      if (data) {
        options(channel,data.videos.map(t=>t.channel));
        options(tag,data.videos.flatMap(t=>t.tags));
      }
      if (!data && sheet.open) sheet.close();
      $('video-state').hidden=!!data;
      $('video-state').textContent=data?'':'影片模組已停用。';
      $('video-work').hidden=!data;
      render();
    }
  };
}
