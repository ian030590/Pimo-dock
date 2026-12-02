import { node } from './problem.js';

export function setup({ $, api, command }) {
  const el = id => $('lit-' + id);
  const form = el('form'), dialog = el('dialog');
  let lastSync, selected, status, listRevision = 0, detailRevision = 0, listSignature, detailSignature, collectionSignature;
  let initial, feedback='';
  function settingsStatus(connection) {
    const z=connection.saved?.zotero,w=connection.saved?.webdav;
    el('zstate').textContent=z?'已設定 · 使用者 ID '+z.userId:'尚未設定';
    el('wstate').textContent=w?'已設定 · '+(w.region==='eu'?'歐洲':'美國')+' · '+w.username:'尚未設定';
  }
  function clearSecrets() {
    form.elements.apiKey.value='';
    form.elements.password.value='';
  }
  el('settings').onclick = () => {
    initial=status?.saved??{};
    const f=form.elements;
    f.userId.value=initial.zotero?.userId??'';
    f.region.value=initial.webdav?.region??'us';
    f.username.value=initial.webdav?.username??'';
    clearSecrets();
    f.apiKey.placeholder=initial.zotero?'已儲存':'';
    f.password.placeholder=initial.webdav?'已儲存':'';
    f.clearZ.checked=f.clearW.checked=false;
    form.querySelector('.problem').hidden=true;
    dialog.showModal();
  };
  el('close').onclick = () => dialog.close();
  dialog.onclose = clearSecrets;
  form.onsubmit = event => {
    event.preventDefault();
    const f=form.elements,z={},w={},change={};
    if(f.apiKey.value) z.apiKey=f.apiKey.value;
    if(f.userId.value!==(initial.zotero?.userId??'')) z.userId=f.userId.value;
    if(f.password.value) w.password=f.password.value;
    if(f.username.value!==(initial.webdav?.username??'')) w.username=f.username.value;
    if(f.region.value!==(initial.webdav?.region??'us')) w.region=f.region.value;
    if(f.clearZ.checked) change.zotero=null;
    else if(Object.keys(z).length) change.zotero=z;
    if(f.clearW.checked) change.webdav=null;
    else if(Object.keys(w).length) change.webdav=w;
    if(!Object.keys(change).length && !initial.zotero && !initial.webdav) {
      const problem=form.querySelector('.problem');
      problem.textContent='沒有變更。請輸入 Zotero 使用者 ID 和 API 金鑰，或 pCloud 使用者名稱和密碼。';
      problem.hidden=false; problem.focus(); return;
    }
    form.querySelector('.problem').replaceChildren();
    command(async () => {
      const connection=await api('/api/literature/connection',change);
      status=connection;
      settingsStatus(connection);
      feedback=connection.changed?'連線設定已儲存':'沒有變更';
      dialog.close();
      el('state').textContent=feedback;
    });
  };
  el('sync').onclick = () => command(async () => {
    feedback='';
    el('state').textContent = '正在同步文獻…';
    el('sync').setAttribute('aria-busy','true');
    try { lastSync = await api('/api/literature/sync', {}); }
    finally { el('sync').removeAttribute('aria-busy'); }
  });
  function link(label, href) {
    const a = node('a',label);
    a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
    return a;
  }
  const labels={journalArticle:'期刊文章',book:'書籍',bookSection:'書籍章節',thesis:'學位論文',conferencePaper:'會議論文',report:'報告',webpage:'網頁',document:'文件',attachment:'附件'};
  const roles={author:'作者',editor:'編者',translator:'譯者',bookAuthor:'書籍作者',contributor:'貢獻者',seriesEditor:'系列編者',reviewedAuthor:'受評作者',director:'導演'};
  const columns={title:'標題',creator:'建立者',year:'年份',publicationTitle:'出版物',attachment:'附件',dateAdded:'加入日期',itemType:'項目類型'};
  const collator=new Intl.Collator('zh-TW',{numeric:true});
  const closed=new Set(), folded=new Set();
  const phone=window.matchMedia('(max-width:63.999rem)');
  let screen='collections', collection='', catalog={collections:[]}, items=[], sort='title', direction=1;
  const defaultKeys=['title','creator','year','publicationTitle','attachment'];
  const widths={title:150,creator:104,year:60,publicationTitle:120,attachment:56,dateAdded:164,itemType:92};
  const minimum={title:96,creator:64,year:48,publicationTitle:72,attachment:48,dateAdded:96,itemType:64};
  const storageKey='pimo.literature.layout';
  let saved={};
  try { saved=JSON.parse(localStorage.getItem(storageKey))||{}; } catch {}
  const sizes={};
  for(const key of [...Object.keys(columns),'tree','detail']) {
    if(Number.isFinite(saved.sizes?.[key])) sizes[key]=Math.min(4096,Math.max(minimum[key]||0,saved.sizes[key]));
  }
  let visible=Array.isArray(saved.visible)?Object.keys(columns).filter(k=>k==='title'||saved.visible.includes(k)):defaultKeys;
  function saveLayout() {
    try { localStorage.setItem(storageKey,JSON.stringify({sizes,visible})); } catch {}
  }
  function separator(handle,label,startResize,reset,minimumValue) {
    handle.tabIndex=0;
    handle.setAttribute('role','separator');
    handle.setAttribute('aria-orientation','vertical');
    handle.setAttribute('aria-label',label);
    handle.setAttribute('aria-valuemin',minimumValue);
    let start, resize, pointer;
    handle.onpointerdown=e=>{
      if(e.button!==0 || pointer!==undefined) return;
      e.preventDefault(); handle.focus(); handle.setPointerCapture(e.pointerId);
      pointer=e.pointerId; start=e.clientX; resize=startResize();
    };
    handle.onpointermove=e=>{
      if(e.pointerId===pointer) resize(e.clientX-start);
    };
    handle.onlostpointercapture=()=>{ pointer=undefined; saveLayout(); };
    handle.onkeydown=e=>{
      if(e.key!=='ArrowLeft' && e.key!=='ArrowRight') return;
      e.preventDefault(); startResize()(e.key==='ArrowRight'?16:-16); saveLayout();
    };
    handle.ondblclick=()=>{ reset(); saveLayout(); };
  }
  const work=el('work');
  function paneWidths() {
    if(phone.matches || !work.clientWidth) return;
    const rem=parseFloat(getComputedStyle(document.documentElement).fontSize);
    const space=work.clientWidth-2*rem;
    const sideSpace=Math.max(26*rem,space-20*rem);
    const tree=Math.max(10*rem,Math.min(sizes.tree??Math.max(12*rem,space*.18),sideSpace-16*rem));
    const detail=Math.max(16*rem,Math.min(sizes.detail??space*.29,sideSpace-tree));
    for(const [key,width] of Object.entries({tree,detail})) {
      work.style.setProperty('--lit-'+key,width+'px');
      const handle=el(key+'-resize');
      handle.setAttribute('aria-valuenow',Math.round(width));
      handle.setAttribute('aria-valuemin',Math.round((key==='tree'?10:16)*rem));
      handle.setAttribute('aria-valuemax',Math.round(sideSpace-(key==='tree'?detail:tree)));
    }
  }
  for(const [key,label,sign] of [['tree','分類欄寬度',1],['detail','詳情欄寬度',-1]]) {
    const handle=el(key+'-resize');
    separator(handle,label,()=>{
      const initial=el(key).getBoundingClientRect().width;
      return delta=>{
        sizes[key]=Math.max(+handle.getAttribute('aria-valuemin'),Math.min(initial+delta*sign,+handle.getAttribute('aria-valuemax')));
        paneWidths();
      };
    },()=>{ delete sizes[key]; paneWidths(); },0);
  }
  new ResizeObserver(paneWidths).observe(work);
  const heads=el('columns'), group=el('colgroup'), choices=el('choices');
  function columnWidths() {
    if(phone.matches) return;
    let total=0;
    for(const col of group.children) {
      const key=col.dataset.key, width=sizes[key]??widths[key];
      total+=width;
      col.style.width=key==='title'?'':width+'px';
    }
    group.parentElement.style.minWidth=total+'px';
    for(const th of heads.children) {
      th.lastElementChild.setAttribute('aria-valuenow',Math.max(minimum[th.dataset.key],Math.round(th.getBoundingClientRect().width)));
    }
  }
  new ResizeObserver(columnWidths).observe(el('items'));
  function header() {
    const keys=phone.matches?defaultKeys:visible;
    group.replaceChildren(); heads.replaceChildren();
    for(const key of keys) {
      const col=node('col'), th=node('th'), b=node('button',columns[key]), handle=node('span',undefined,'lit-grip');
      col.dataset.key=th.dataset.key=key;
      group.append(col); heads.append(th); th.append(b,handle);
      b.onclick=()=>sortedBy(key);
      separator(handle,columns[key]+'欄寬',()=>{
        const initial=th.getBoundingClientRect().width;
        const next=th.nextElementSibling?.dataset.key;
        const adjacent=next && (sizes[next]??widths[next]);
        const titleWidth=heads.firstElementChild.getBoundingClientRect().width;
        return delta=>{
          const width=Math.min(4096,Math.max(minimum[key],Math.round(initial+delta)));
          sizes[key]=width;
          if(key!=='title') sizes.title=Math.max(minimum.title,Math.round(titleWidth));
          if(next) sizes[next]=Math.min(4096,Math.max(minimum[next],Math.round(adjacent+initial-width)));
          columnWidths();
        };
      },()=>{
        delete sizes[key];
        const next=th.nextElementSibling;
        if(next) delete sizes[next.dataset.key];
        columnWidths();
      },minimum[key]);
      handle.setAttribute('aria-valuemax',4096);
    }
    columnWidths();
  }
  for(const [key,label] of Object.entries(columns)) {
    const option=node('label'), input=node('input');
    input.type='checkbox'; input.checked=visible.includes(key); input.disabled=key==='title';
    option.append(input,node('span',label)); choices.append(option);
    input.onchange=()=>{
      visible=Object.keys(columns).filter(k=>k===key?input.checked:visible.includes(k));
      saveLayout(); header(); listSignature=undefined; rows(items);
    };
  }
  heads.oncontextmenu=e=>{
    if(phone.matches) return;
    e.preventDefault(); choices.showPopover(); choices.querySelector('input:enabled')?.focus();
  };
  choices.ontoggle=e=>{
    if(e.newState!=='open') return;
    const anchor=el('choose').getBoundingClientRect();
    choices.style.top=Math.max(0,Math.min(anchor.bottom+16,window.innerHeight-choices.offsetHeight))+'px';
    choices.style.left=Math.max(0,anchor.right-choices.offsetWidth)+'px';
  };
  header();
  function icon(type) {
    const icons=el('icons').content;
    const glyph=type==='attachment'?'file':type;
    const known=Object.hasOwn(labels,glyph)||glyph==='pdf'||glyph==='file';
    return icons.querySelector('[data-type="'+(known?glyph:'document')+'"]').cloneNode(true);
  }
  function collectionName() {
    if(collection==='unfiled') return '未分類項目';
    return catalog.collections.find(c=>c.key===collection)?.name || '我的文獻庫';
  }
  function heading(focus=false) {
    const level=phone.matches?screen:'collections';
    el('work').dataset.screen=level;
    const type=level==='detail' && items.find(i=>i.key===selected)?.itemType;
    const title=level==='collections'?'文獻':level==='items'?collectionName():labels[type] || type || '文獻詳情';
    if(el('title').textContent!==title) el('title').textContent=title;
    el('back').setAttribute('aria-label',level==='collections'?'返回學習':level==='items'?'返回分類':'返回項目');
    if(focus) el('title').focus();
  }
  function drill(next) {
    if(!phone.matches) return;
    screen=next;
    history.pushState({...history.state,literature:{screen,collection,selected}},'');
    heading(true);
  }
  function restore(focus) {
    if(location.hash!=='#literature') return;
    const state=history.state?.literature;
    screen=state?.screen || 'collections'; collection=state?.collection || ''; selected=state?.selected;
    detailRevision++;
    heading(focus); tree();
    if(focus && !el('work').hidden) reload();
  }
  window.addEventListener('popstate',()=>restore(true));
  window.addEventListener('hashchange',()=>restore(false));
  phone.addEventListener('change',()=>{
    if(phone.matches && !['title','creator','year','dateAdded'].includes(sort)) {
      sort='title'; direction=1;
    }
    header(); listSignature=undefined; rows(items); paneWidths(); heading();
    if(phone.matches && choices.matches(':popover-open')) choices.hidePopover();
  });
  el('back').onclick=e=>{
    if(phone.matches && screen!=='collections') { e.preventDefault(); history.back(); }
  };
  function tree() {
    const signature=JSON.stringify([catalog.collections,catalog.total,catalog.unfiled,collection,[...folded]]);
    if(signature===collectionSignature) return;
    collectionSignature=signature;
    const root=el('tree'), focused=root.contains(document.activeElement)?document.activeElement.dataset.key:null;
    const children=new Map(), keys=new Set(catalog.collections.map(c=>c.key));
    for(const c of catalog.collections) {
      const parent=keys.has(c.parent)?c.parent:null;
      if(!children.has(parent)) children.set(parent,[]);
      children.get(parent).push(c);
    }
    const rows=[], seen=new Set();
    function add(key,name,count,level,parent,branch) {
      const row=node('button'), label=node('span',name), arrow=node('span',branch?(folded.has(key)?'▸':'▾'):'','lit-arrow');
      row.dataset.key=key; row.tabIndex=key===(focused??collection)?0:-1;
      row.setAttribute('role','treeitem'); row.setAttribute('aria-level',level);
      row.setAttribute('aria-selected',String(key===collection)); row.style.paddingInlineStart=Math.min(level-1,5)*0.5+'rem';
      if(branch) row.setAttribute('aria-expanded',String(!folded.has(key)));
      arrow.setAttribute('aria-hidden','true');
      row.append(arrow,label,node('small',String(count??0)));
      function toggle() {
        if(folded.has(key)) folded.delete(key); else folded.add(key);
        tree(); el('tree').querySelector('[data-key="'+key+'"]').focus();
      }
      row.onclick=e=>{
        if(branch && e.target===arrow) return toggle();
        collection=key; selected=null; tree(); drill('items'); filter();
      };
      row.onkeydown=e=>{
        let target;
        if(e.key==='ArrowDown') target=row.nextElementSibling;
        else if(e.key==='ArrowUp') target=row.previousElementSibling;
        else if(e.key==='ArrowRight' && branch) { if(folded.has(key)) toggle(); else target=row.nextElementSibling; }
        else if(e.key==='ArrowLeft') {
          if(branch && !folded.has(key)) toggle(); else target=root.querySelector('[data-key="'+(parent??'')+'"]');
        } else return;
        e.preventDefault(); if(target) { row.tabIndex=-1; target.tabIndex=0; target.focus(); }
      };
      rows.push(row);
    }
    add('','我的文獻庫',catalog.total,1,null,true);
    function descend(parent,level) {
      for(const c of children.get(parent)??[]) {
        if(seen.has(c.key)) continue;
        seen.add(c.key); add(c.key,c.name,c.count,level,parent,children.has(c.key));
        if(!folded.has(c.key)) descend(c.key,level+1);
      }
    }
    if(!folded.has('')) descend(null,2);
    add('unfiled','未分類項目',catalog.unfiled,1,null,false);
    root.replaceChildren(...rows);
    if(focused!=null) (rows.find(r=>r.dataset.key===focused)??rows[0]).focus();
  }
  function detail(data) {
    const signature=JSON.stringify([data??items.length,status?.webdav]);
    if(signature===detailSignature) return;
    detailSignature=signature;
    const panel=el('detail');
    panel.dataset.key=data?.item.key??'';
    panel.replaceChildren();
    if(!data) { panel.append(node('p',items.length+' 個項目')); return; }
    const {item,attachments,collections}=data;
    panel.append(node('h2',item.title||item.filename||'未命名文獻'));
    function section(title,...parts) {
      const box=node('details'); box.open=!closed.has(title);
      box.ontoggle=()=>{ if(box.isConnected) { if(box.open) closed.delete(title); else closed.add(title); } };
      box.append(node('summary',title),...parts); panel.append(box);
    }
    const info=node('dl');
    function field(label,value) {
      if(!value) return;
      const dd=node('dd'); dd.append(value); info.append(node('dt',label),dd);
    }
    field('項目類型',labels[item.itemType]??item.itemType); field('標題',item.title);
    if(item.creatorDetails?.length) for(const c of item.creatorDetails) field(roles[c.type]||c.type||'作者',c.name||[c.lastName,c.firstName].filter(Boolean).join(', '));
    else for(const c of item.creators) field('作者',c);
    const values={...item,...item.fields};
    for(const key of ['date','accessDate','dateAdded','dateModified']) {
      if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(values[key])) {
        const date=new Date(values[key]);
        if(Number.isFinite(date.getTime())) values[key]=date.toLocaleString('zh-TW');
      }
    }
    for(const [key,label] of Object.entries({publicationTitle:'出版物',volume:'卷',issue:'期',pages:'頁',date:'日期',series:'系列',publisher:'出版者',place:'地點',edition:'版本',ISBN:'ISBN',ISSN:'ISSN'})) field(label,values[key]);
    if(item.DOI) field('DOI',link(item.DOI,'https://doi.org/'+item.DOI.split('/').map(encodeURIComponent).join('/')));
    if(/^https?:\/\//i.test(item.url)) field('URL',link(item.url,item.url));
    for(const [key,label] of Object.entries({accessDate:'存取日期',language:'語言',shortTitle:'簡短標題',extra:'其他',dateAdded:'加入日期',dateModified:'修改日期'})) field(label,values[key]);
    section('資訊',info);
    if(item.abstractNote?.trim()) section('摘要',node('p',item.abstractNote));
    if(attachments.length) section('附件',...attachments.map(f=>{
      const name=f.filename||f.title||f.key;
      const a=link(status?.webdav?name:name+'（pCloud WebDAV 尚未設定）','/api/literature/file/'+f.key);
      a.prepend(icon(f.contentType==='application/pdf'?'pdf':'file')); return a;
    }));
    if(item.tags.length) {
      const chips=node('div',undefined,'lit-tags');
      chips.append(...item.tags.map(t=>node('span',t)));
      section('標籤',chips);
    }
    section('文獻庫與分類',node('p',['我的文獻庫',...collections].join('、')));
  }
  const readList=()=>api('/api/read/literature.list?'+new URLSearchParams({q:el('search').value,...(collection?{collection}:{})}));
  function sortedBy(key) {
    direction=sort===key?-direction:1; sort=key; rows(items);
  }
  function rows(list) {
    items=list;
    const signature=JSON.stringify([list,selected,status?.zotero,sort,direction]);
    if(signature===listSignature) return;
    listSignature=signature;
    const body=el('list'), focused=body.contains(document.activeElement)?document.activeElement.dataset.key:null;
    const tableRows=list.map(i=>{
      const names=i.lastNames?.length?i.lastNames:i.creators;
      return {...i,creator:names.length>2?names[0]+' 等':names.join(' 與 ')};
    }).sort((a,b)=>direction*collator.compare(a[sort],b[sort])||a.key.localeCompare(b.key));
    body.replaceChildren(...tableRows.map((i,index)=>{
      const tr=node('tr');
      tr.dataset.key=i.key; tr.tabIndex=(selected?i.key===selected:index===0)?0:-1;
      if(i.key===selected) tr.setAttribute('aria-current','true');
      const title=node('td'), name=node('strong',i.title||'未命名文獻');
      title.append(icon(i.itemType),name);
      const creator=node('td',i.creator); creator.append(node('span',i.year?' ('+i.year+')':'','lit-mobile'));
      const attachment=node('td');
      if(i.attachment && i.attachment!=='none') {
        attachment.append(icon(i.attachment)); attachment.setAttribute('aria-label',i.attachment==='pdf'?'PDF':'附件');
      }
      const cells={title,creator,attachment};
      for(const key of phone.matches?defaultKeys:visible) {
        const cell=cells[key]??node('td',key==='dateAdded' && i.dateAdded?new Date(i.dateAdded).toLocaleDateString('zh-TW'):key==='itemType'?labels[i.itemType]??i.itemType:i[key]);
        tr.append(cell);
      }
      tr.onclick=()=>{
        selected=i.key;
        rows(items);
        if(!phone.matches) body.querySelector('[data-key="'+selected+'"]').focus({preventScroll:true});
        drill('detail'); loadDetail();
      };
      tr.onkeydown=e=>{
        if(e.key==='Enter'||e.key===' ') { e.preventDefault(); tr.click(); return; }
        if(!['ArrowUp','ArrowDown'].includes(e.key)) return;
        e.preventDefault();
        const next=e.key==='ArrowUp'?tr.previousElementSibling:tr.nextElementSibling;
        if(next) { selected=next.dataset.key; rows(items); body.querySelector('[data-key="'+selected+'"]').focus(); loadDetail(); }
      };
      return tr;
    }));
    if(focused) body.querySelector('[data-key="'+focused+'"]')?.focus({preventScroll:true});
    for(const th of heads.children) {
      const key=th.dataset.key;
      th.setAttribute('aria-sort',key===sort?(direction===1?'ascending':'descending'):'none');
      th.firstChild.textContent=columns[key]+(key===sort?(direction===1?' ↑':' ↓'):'');
    }
    columnWidths();
    el('sort').value=sort;
    el('direction').textContent=direction===1?'↑':'↓';
    el('direction').setAttribute('aria-label',direction===1?'升冪，切換為降冪':'降冪，切換為升冪');
    el('empty').textContent=list.length?'':status?.zotero?'沒有符合的文獻。':'請開啟連線設定，連接 Zotero。';
  }
  el('sort').onchange=e=>sortedBy(e.target.value);
  el('direction').onclick=()=>sortedBy(sort);
  function applyList(list) {
    if(selected && !list.some(i=>i.key===selected)) {
      selected=null;
      detailRevision++;
      if(phone.matches && screen==='detail' && location.hash==='#literature') history.back();
    }
    rows(list);
    if(!selected) detail(null);
  }
  async function loadDetail() {
    const token=++detailRevision;
    if(el('detail').dataset.key!==selected) { detailSignature=undefined; el('detail').replaceChildren(); }
    try {
      const data=await api('/api/read/literature.detail?key='+selected);
      if(token===detailRevision) detail(data);
    } catch(error) { if(token===detailRevision) el('state').textContent=error.what||'讀取文獻失敗。'; }
  }
  async function reload() {
    const token=++listRevision, detailToken=detailRevision;
    try {
      const list=await readList();
      if(token!==listRevision) return;
      applyList(list);
      if(selected && detailToken===detailRevision) await loadDetail();
    } catch(error) { if(token===listRevision) el('state').textContent=error.what||'讀取文獻失敗。'; }
  }
  function filter() { detailRevision++; selected=null; detail(null); return reload(); }
  el('search').oninput=filter;
  if(history.state?.literature && location.hash==='#literature') {
    ({screen,collection,selected}=history.state.literature);
  }
  return {
    check() { void api('/api/literature/check',{}).catch(()=>{}); },
    async read() {
      const token=listRevision, detailToken=detailRevision, key=selected;
      const [connection,info,list] = await Promise.all([api('/api/literature/connection'),api('/api/read/literature.collections'),readList()]);
      const data = detailToken===detailRevision && key && list.some(i=>i.key===key) ? await api('/api/read/literature.detail?key='+key) : null;
      return {connection,info,list,data,token,detailToken};
    },
    render(result) {
      el('work').hidden = !result;
      el('settings').disabled=!result;
      el('sync').disabled = !result?.connection.zotero;
      if (!result) { dialog.close(); if(el('state').textContent!=='文獻模組已停用。') el('state').textContent='文獻模組已停用。'; return; }
      const {connection,info,list,data,token,detailToken} = result;
      status=connection;
      let state = info.synced ? '上次同步 '+new Date(info.synced).toLocaleString('zh-TW')+' · '+info.count+' 筆文獻 · '+info.attachments+' 份附件' : '尚未同步';
      if (lastSync && info.synced===lastSync.synced) state += ' · 新增或更新 '+lastSync.changed+' 筆 · 刪除 '+lastSync.deleted+' 筆';
      if (connection.auto?.checked-info.synced>=60_000) state+=' · 上次檢查 '+new Date(connection.auto.checked).toLocaleString('zh-TW');
      if (connection.auto?.paused) state+=' · 自動同步已暫停，請在連線設定更新 Zotero 金鑰';
      else if (connection.auto?.error) state+=' · 自動同步失敗，稍後重試';
      if(feedback) state=feedback+' · '+state;
      if (el('state').textContent!==state) el('state').textContent=state;
      settingsStatus(connection);
      if (token!==listRevision) return;
      catalog=info;
      if(collection && collection!=='unfiled' && !info.collections.some(c=>c.key===collection)) {
        collection=''; selected=null; filter();
      } else {
        applyList(list);
        if(data && detailToken===detailRevision) detail(data);
      }
      tree(); heading();
    }
  };
}
