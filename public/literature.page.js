import { node } from './problem.js';

export function setup({ $, api, command }) {
  const el = id => $('lit-' + id);
  const form = el('form'), dialog = el('dialog');
  let lastSync, selected, status, revision = 0, listSignature, detailSignature, collectionSignature;
  el('settings').onclick = () => { form.reset(); dialog.showModal(); };
  el('close').onclick = () => dialog.close();
  dialog.onclose = () => form.reset();
  form.onsubmit = event => {
    event.preventDefault();
    command(async () => {
      const values = Object.fromEntries(new FormData(form));
      const change = {};
      if (values.clearZ) change.zotero = null;
      else if (values.userId || values.apiKey) change.zotero = {userId:values.userId, apiKey:values.apiKey};
      if (values.clearW) change.webdav = null;
      else if (values.username || values.password) change.webdav = {url:values.url, username:values.username, password:values.password};
      await api('/api/literature/connection', change);
      dialog.close();
    });
  };
  el('sync').onclick = () => command(async () => {
    el('state').textContent = '正在同步文獻…';
    lastSync = await api('/api/literature/sync', {});
  });
  function link(label, href) {
    const a = node('a',label);
    a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
    return a;
  }
  function detail(data) {
    const signature = JSON.stringify(data);
    if (signature === detailSignature) return;
    detailSignature = signature;
    const panel = el('detail');
    panel.replaceChildren();
    if (!data) return;
    const {item, attachments, collections} = data;
    panel.append(node('h2',item.title || item.filename || '未命名文獻'));
    for (const line of [item.creators.join('、'), [item.year,item.publicationTitle].filter(Boolean).join(' · '),
      item.abstractNote,collections.join('、'),item.tags.join('、')]) if (line) panel.append(node('p',line));
    if (item.DOI) panel.append(link(item.DOI,'https://doi.org/'+item.DOI.split('/').map(encodeURIComponent).join('/')));
    if (/^https?:\/\//i.test(item.url)) panel.append(link('原始網頁',item.url));
    for (const file of attachments) panel.append(link('開啟全文 · '+(file.filename || file.title || file.key),'/api/literature/file/'+file.key));
  }
  function filters() {
    return new URLSearchParams({q:el('search').value, ...(el('filter').value ? {collection:el('filter').value} : {})});
  }
  const readList = () => api('/api/read/literature.list?'+filters());
  function rows(list) {
    const signature = JSON.stringify([list,selected,status?.zotero]);
    if (signature === listSignature) return;
    listSignature = signature;
    el('list').replaceChildren(...list.map(item => {
      const b = node('button',item.title || '未命名文獻','button');
      if (item.key === selected) b.setAttribute('aria-current','true');
      b.append(node('small',[item.creators.join('、'),item.year,item.publicationTitle].filter(Boolean).join(' · ')));
      b.onclick = () => command(async () => { selected=item.key; });
      const li = node('li'); li.append(b); return li;
    }));
    el('empty').textContent = list.length ? '' : status?.zotero ? '沒有符合的文獻。' : '請開啟連線設定，連接 Zotero。';
  }
  async function filter() {
    const token = ++revision;
    try {
      const list = await readList();
      if (token===revision) { selected=null; detail(null); rows(list); }
    } catch (error) { if (token===revision) el('state').textContent=error.what || '讀取文獻失敗。'; }
  }
  el('search').oninput = el('filter').onchange = filter;
  return {
    check() { void api('/api/literature/check',{}).catch(()=>{}); },
    async read() {
      const token=revision;
      const [connection,info,list] = await Promise.all([api('/api/literature/connection'),api('/api/read/literature.collections'),readList()]);
      const data = selected && list.some(i=>i.key===selected) ? await api('/api/read/literature.detail?key='+selected) : null;
      return {connection,info,list,data,token};
    },
    render(result) {
      el('work').hidden = !result;
      el('sync').disabled = !result?.connection.zotero;
      if (!result) { dialog.close(); if(el('state').textContent!=='文獻模組已停用。') el('state').textContent='文獻模組已停用。'; return; }
      const {connection,info,list,data,token} = result;
      status=connection;
      let state = info.synced ? '上次同步 '+new Date(info.synced).toLocaleString('zh-TW')+' · '+info.count+' 筆文獻 · '+info.attachments+' 份附件' : '尚未同步';
      if (lastSync && info.synced===lastSync.synced) state += ' · 新增或更新 '+lastSync.changed+' 筆 · 刪除 '+lastSync.deleted+' 筆';
      if (connection.auto?.checked-info.synced>=60_000) state+=' · 上次檢查 '+new Date(connection.auto.checked).toLocaleString('zh-TW');
      if (connection.auto?.paused) state+=' · 自動同步已暫停，請在連線設定更新 Zotero 金鑰';
      else if (connection.auto?.error) state+=' · 自動同步失敗，稍後重試';
      if (el('state').textContent!==state) el('state').textContent=state;
      el('zstate').textContent=connection.zotero?'已設定':'尚未設定';
      el('wstate').textContent=connection.webdav?'已設定':'尚未設定';
      const select=el('filter'), previous=select.value;
      const signature=JSON.stringify(info.collections);
      if (signature!==collectionSignature) {
        collectionSignature=signature;
        select.replaceChildren(new Option('全部分類',''),...info.collections.map(c=>new Option(c.name,c.key)));
        select.value=info.collections.some(c=>c.key===previous) ? previous : '';
      }
      if (token===revision) { rows(list); detail(data); }
    }
  };
}
