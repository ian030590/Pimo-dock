import { node } from './problem.js';

export function setup({ $, api, command, action, undoAction }) {
  const editor = $('music-editor'), content = $('music-content'), search = $('music-search');
  let view = '首頁', selected, data, original, undoId;
  const target = row => ({ id: row.id, updated: row.updated });
  const values = () => Object.fromEntries(new FormData(editor));
  const button = (label, click, primary = false) => {
    const b = node('button', label, 'button' + (primary ? ' primary' : ''));
    b.type = 'button';
    b.onclick = click;
    return b;
  };
  function discard() {
    if (!editor.hidden && JSON.stringify(values()) !== original && !confirm('放棄目前編輯的內容？')) return false;
    editor.hidden = true;
    return true;
  }
  function feedback(message, id) {
    undoId = id;
    $('music-feedback').hidden = false;
    $('music-feedback').firstElementChild.textContent = message;
    $('music-undo').hidden = !id;
    if (id) $('music-undo').focus();
  }
  function save(name, input, message, fromEditor = false) {
    if (!fromEditor && !discard()) return;
    command(async () => {
      $('music-work').inert = true;
      let receipt;
      try { receipt = await action('music.' + name, input); }
      finally { $('music-work').inert = false; }
      editor.hidden = true;
      if (name === 'playlist.create') selected = receipt.result?.id;
      feedback(message, receipt.id);
    });
  }
  $('music-undo').onclick = () => {
    if (discard()) command(async () => {
      await undoAction(undoId);
      feedback('已復原。');
      $('music-nav').querySelector('[aria-current]')?.focus();
    });
  };
  function edit(kind, row) {
    if (!discard()) return;
    editor.replaceChildren();
    const isTrack = kind === 'track', isLog = kind === 'listen';
    const label = isLog ? '記錄聆聽' : (row ? '編輯' : '新增') + (isTrack ? '歌曲' : '歌單');
    editor.append(node('h2', label));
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
    if (isLog) {
      editor.append(node('p', row.title + ' · ' + row.artist));
      field('at', '聆聽時間（台北）', 'datetime-local', new Date(Date.now()+28800000).toISOString().slice(0,16), 0, true);
    } else if (isTrack) {
      field('title','曲名','text',row?.title,200,true);
      field('artist','歌手','text',row?.artist,200,true);
      field('album','專輯','text',row?.album,200);
      field('link','歌曲連結','url',row?.link,2048).pattern = 'https?://.+';
      field('tags','標籤（以逗號分隔）','text',row?.tags.join('，'));
      const rating = field('rating','評分（1 至 5）','number',row?.rating);
      rating.min = 1;
      rating.max = 5;
    } else field('name','歌單名稱','text',row?.name,200,true);
    field('note','備註','textarea',isLog ? '' : row?.note,8000);
    const submit = node('button','儲存','button primary');
    editor.append(submit, button('取消', () => { if (discard()) $('music-nav').querySelector('[aria-current]').focus(); }));
    editor.onsubmit = event => {
      event.preventDefault();
      const f = values();
      if (isTrack) {
        f.tags = f.tags.split(/[,，]/).map(s=>s.trim()).filter(Boolean);
        f.rating = f.rating ? Number(f.rating) : null;
      }
      if (isLog) f.at = new Date(f.at + '+08:00').toISOString();
      save(kind + '.' + (isLog ? 'add' : row ? 'edit' : 'create'), {...(row && target(row)), ...f}, '已儲存。', true);
    };
    editor.hidden = false;
    original = JSON.stringify(values());
    editor.querySelector('input').focus();
  }
  function download(kind, id) {
    command(async () => {
      const {csv,text} = await api('/api/read/music.export.' + kind + (id ? '?id=' + id : ''));
      const a = node('a');
      a.href = URL.createObjectURL(new Blob([csv ?? text], {type: csv ? 'text/csv;charset=utf-8' : 'audio/x-mpegurl'}));
      a.download = ({tracks:'曲庫.csv',listens:'聆聽紀錄.csv',playlist:'歌單.m3u'})[kind];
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
    const r = node('div', undefined, 'music-row');
    r.append(node('strong',title));
    if (detail) r.append(node('p',detail));
    parent.append(r);
    return r;
  }
  function tools(parent,...items) {
    const box = node('div',undefined,'music-tools');
    box.append(...items);
    parent.append(box);
  }
  function song(parent,t,full) {
    const r = entry(parent,t.title,[t.artist,t.album,...t.tags,t.rating && t.rating+' / 5'].filter(Boolean).join(' · '));
    if (t.note) r.append(node('p',t.note));
    if (t.link) {
      const a = node('a','開啟歌曲連結');
      a.href = t.link;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      r.append(a);
    }
    tools(r,button('剛聽過',()=>save('listen.add',target(t),'已記錄聆聽。')),
      button(t.want?'移出想聽':'加入想聽',()=>save('want',target(t),'已更新想聽清單。')));
    if (full) tools(r,button('補記聆聽',()=>edit('listen',t)),button('編輯歌曲',()=>edit('track',t)),
      button('刪除歌曲',()=>save('track.delete',target(t),'已刪除歌曲。')));
  }
  function render() {
    if (!data) return;
    const {home,library} = data;
    content.replaceChildren();
    $('music-search-wrap').hidden = view !== '曲庫';
    $('music-nav').replaceChildren(...['首頁','曲庫','歌單'].map(v=>{
      const b = button(v,()=>{ if(discard()) { view=v; render(); $('music-nav').querySelector('[aria-current]').focus(); } },v===view);
      if(v===view) b.setAttribute('aria-current','page');
      return b;
    }));
    if(view==='首頁') {
      const recent=section('最近聽過');
      if (!home.recent.length) recent.append(node('p','還沒有聆聽紀錄。'));
      for(const l of home.recent) {
        const time = new Date(l.at).toLocaleString('zh-TW',{timeZone:'Asia/Taipei',hour12:false});
        const r=entry(recent,l.title,l.artist+' · '+time);
        if(l.note) r.append(node('p',l.note));
        r.append(button('刪除紀錄',()=>save('listen.delete',target(l),'已刪除聆聽紀錄。')));
      }
      const want=section('想聽');
      if(!home.want.length) want.append(node('p','想聽清單是空的。'));
      home.want.forEach(t=>song(want,t,false));
      const top=section('本月常聽');
      if(!home.artists.length) top.append(node('p','本月還沒有聆聽紀錄。'));
      for(const [label,rows] of [['歌手',home.artists],['歌曲',home.tracks]]) if(rows.length) {
        top.append(node('h3',label));
        for(const r of rows) entry(top,[r.title,r.artist].filter(Boolean).join(' · '),r.count+' 次');
      }
    } else if(view==='曲庫') {
      const list=section('歌曲');
      list.append(button('新增歌曲',()=>edit('track'),true));
      const q=search.value.trim().toLowerCase();
      const rows=library.filter(t=>[t.title,t.artist,t.album,t.note,...t.tags].some(s=>s.toLowerCase().includes(q)));
      if(!rows.length) list.append(node('p',q?'找不到符合的歌曲。':'曲庫還沒有歌曲。'));
      rows.forEach(t=>song(list,t,true));
      tools(section('匯出'),button('曲庫 CSV',()=>download('tracks')),button('聆聽紀錄 CSV',()=>download('listens')));
    } else {
      const list=section('我的歌單');
      list.append(button('新增歌單',()=>edit('playlist'),true));
      if(!home.playlists.length) list.append(node('p','還沒有歌單。'));
      for(const p of home.playlists) tools(list,button(p.name,()=>{ if(discard()) {selected=p.id; render();} }));
      const p=home.playlists.find(p=>p.id===selected) ?? home.playlists[0];
      if(!p) return;
      const detail=section(p.name);
      if(p.note) detail.append(node('p',p.note));
      tools(detail,button('編輯歌單',()=>edit('playlist',p)),button('刪除歌單',()=>save('playlist.delete',target(p),'已刪除歌單。')),
        button('匯出 M3U',()=>download('playlist',p.id)));
      const candidates=library.filter(t=>!p.tracks.includes(t.id));
      if(candidates.length) {
        const l=node('label','加入歌曲'), select=node('select');
        for(const t of candidates) { const o=node('option',t.title+' · '+t.artist); o.value=t.id; select.append(o); }
        l.append(select);
        detail.append(l,button('加入歌單',()=>save('playlist.add',{...target(p),track:select.value},'已加入歌曲。')));
      }
      if(!p.tracks.length) detail.append(node('p','歌單還沒有歌曲。'));
      const songs=new Map(library.map(t=>[t.id,t]));
      p.tracks.forEach((id,i)=>{
        const t=songs.get(id);
        if(!t) return;
        const r=entry(detail,(i+1)+'. '+t.title,t.artist), input={...target(p),track:id};
        if(t.link) {
          const a=node('a','開啟歌曲連結'); a.href=t.link; a.target='_blank'; a.rel='noopener noreferrer'; r.append(a);
        }
        const move=(label,direction,disabled)=>{
          const b=button(label,()=>save('playlist.move',{...input,direction},'已調整曲序。'));
          b.setAttribute('aria-label',label+'「'+t.title+'」'); b.disabled=disabled; return b;
        };
        tools(r,move('上移','up',i===0),move('下移','down',i===p.tracks.length-1),
          button('移除',()=>save('playlist.remove',input,'已從歌單移除。')));
      });
    }
  }
  search.oninput=render;
  return {
    async read() {
      const [home,library]=await Promise.all(['home','library'].map(name=>api('/api/read/music.'+name)));
      return {home,library};
    },
    render(result) {
      if (data !== undefined && JSON.stringify(data) === JSON.stringify(result)) return;
      data=result;
      $('music-state').hidden=!!data;
      $('music-state').textContent=data?'':'音樂模組已停用。';
      $('music-work').hidden=!data;
      render();
    }
  };
}
