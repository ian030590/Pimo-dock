import { browserProblem, node, showProblem } from './problem.js';

const root='/api/research-rag/';
const kinds={notes:'筆記',gaps:'研究缺口',statistics:'統計方法',methods:'研究方法',ask:'自由提問'};
const engines={claude:'Claude',codex:'Codex'};
const paperStates={pending:'等待全文',ready:'全文已索引',no_pdf:'沒有 PDF',no_text:'掃描檔無文字',failed:'全文讀取失敗'};
const jobStates={queued:'排隊中',expanding:'正在擴展查詢',answering:'正在撰寫',ready:'草稿已完成',failed:'分析失敗',cancelled:'已取消'};
const active=job=>['queued','expanding','answering'].includes(job.status);
const when=new Intl.DateTimeFormat('zh-TW',{dateStyle:'short',timeStyle:'short',timeZone:'Asia/Taipei'});
const credits=p=>[p.creators.join('、'),p.year].filter(Boolean).join(' · ');
const setText=(el,value)=>{if(el.textContent!==value) el.textContent=value;};

export function researchRag({el,api,action,command,feedback,button,edit,write}) {
  const form=el('analysis-form'), {kind,scope,engine,prompt}=form.elements;
  const picker=el('picker'), citation=el('citation'), jobs=new Map(), notes=new Map();
  let topic,overview,timer,loading,controller,again=false,epoch=0,catalog=[],chosen=new Set();
  const visible=()=>topic && location.hash==='#research' && !document.hidden && document.body.dataset.session==='owner';
  const pending=()=>overview?.literature.filter(p=>p.status==='pending').length || 0;
  const target=()=>({id:topic.id,updated:topic.updated});
  const problem=e=>showProblem(el('rag-problem'),browserProblem(e));
  for(const control of [kind,scope,engine]) {
    try {
      const value=localStorage.getItem('research.'+control.name);
      if([...control.options].some(o=>o.value===value)) control.value=value;
    } catch {}
    control.onchange=()=>{
      prompt.setCustomValidity('');
      try {localStorage.setItem('research.'+control.name,control.value);} catch {}
      analysis();
    };
  }
  function analysis() {
    const empty=scope.value==='topic' && !topic?.literature.length;
    prompt.required=kind.value==='ask';
    el('start').disabled=empty || !overview;
    setText(el('analysis-state'),[!overview?.bridge.online && '代理主機未連線，分析會排隊。',
      pending() && pending()+' 篇文獻等待全文。',empty && '主題尚未加入文獻。'].filter(Boolean).join('\n'));
  }
  function cite(c,opener) {
    el('cite-title').textContent=c.title || c.key;
    el('cite-body').replaceChildren(node('p',credits(c)),node('p',c.page===null?'摘要':'第 '+c.page+' 頁'),
      node('blockquote',c.quote),node('p',c.verified?'原句已核對':'原句未核對'));
    citation.onclose=()=>{if(opener.isConnected && location.hash==='#research') opener.focus({preventScroll:true});};
    citation.showModal();
    el('cite-close').focus();
  }
  el('cite-close').onclick=()=>citation.close();
  citation.querySelector('a').onclick=()=>citation.close();
  function content(data,sectionHeading) {
    const body=node('div',undefined,'research-prose');
    if(data.kind==='gaps') body.append(node('p','研究缺口只反映你的文獻庫，不等於整個領域沒有人做過。'));
    let number=0;
    for(const section of data.sections) {
      body.append(node(sectionHeading,section.heading));
      for(const item of section.items) {
        if(item.basis==='inference') body.append(node('small','推論'));
        body.append(node('p',item.text));
        if(item.citations.length) {
          const links=node('div',undefined,'research-tools');
          for(const c of item.citations) {
            const b=button('['+(++number)+']',()=>cite(c,b));
            b.setAttribute('aria-label','引用 '+number);b.setAttribute('aria-haspopup','dialog');links.append(b);
          }
          body.append(links);
        }
      }
    }
    return body;
  }
  function renderNotes() {
    const list=el('notes');
    for(const [id,d] of notes) if(!topic.notes.some(n=>n.id===id)) {d.remove();notes.delete(id);}
    for(const n of topic.notes) {
      let d=notes.get(n.id);
      if(!d) {d=node('details');notes.set(n.id,d);list.append(d);}
      if(d.dataset.updated===String(n.updated)) continue;
      d.dataset.updated=n.updated;
      const tools=node('div',undefined,'research-tools');
      tools.append(button('編輯筆記',()=>edit('note',n)),button('刪除筆記',()=>write('note.delete',{...target(),childId:n.id})));
      d.replaceChildren(node('summary',n.title),content(n,'h4'),tools);
    }
  }
  function renderPapers() {
    const list=el('papers'), statuses=new Map(overview?.literature.map(p=>[p.key,p.status]));
    const current=new Map([...list.children].map(row=>[row.dataset.key,row]));
    for(const p of topic.literature) {
      let row=current.get(p.key);
      if(!row) {
        row=node('article');row.dataset.key=p.key;
        row.append(node('strong'),node('small'),node('span'),button('移除',()=>write('literature.remove',{...target(),key:p.key})));
        list.append(row);
      }
      current.delete(p.key);
      setText(row.children[0],p.title||p.key);setText(row.children[1],credits(p));
      setText(row.children[2],paperStates[statuses.get(p.key)]||'');
    }
    for(const row of current.values()) row.remove();
    el('retry').hidden=!overview?.literature.some(p=>p.status==='failed');
    el('add-paper').hidden=!overview;
    el('add-paper').disabled=topic.literature.length>=100;
  }
  function choices() {
    const q=el('paper-search').value.trim().toLowerCase(),cap=Math.min(50,100-topic.literature.length);
    const rows=catalog.filter(p=>[p.title,...p.creators,p.year,p.publicationTitle].some(s=>s?.toLowerCase().includes(q))).slice(0,100);
    const list=el('choices');
    function count() {
      setText(el('count'),'已選 '+chosen.size+'／'+cap+' 篇');
      el('add-selected').disabled=!chosen.size;
      for(const c of list.querySelectorAll('input')) c.disabled=!c.checked && chosen.size>=cap;
    }
    list.replaceChildren(...rows.map(p=>{
      const label=node('label'),check=node('input');
      Object.assign(check,{type:'checkbox',value:p.key,checked:chosen.has(p.key)});
      check.onchange=()=>{if(check.checked) chosen.add(p.key);else chosen.delete(p.key);count();};
      label.append(check,node('span',[p.title||p.key,credits(p)].filter(Boolean).join(' · ')));
      return label;
    }));
    if(!rows.length) list.append(node('p','找不到可加入的文獻。'));
    count();
  }
  el('add-paper').onclick=()=>command(async()=>{
    const id=topic.id, all=await api('/api/read/literature.list');
    if(topic?.id!==id || !visible()) return;
    catalog=all.filter(p=>!topic.literature.some(added=>added.key===p.key));
    chosen.clear();el('paper-search').value='';picker.querySelector('.problem').hidden=true;
    choices();picker.showModal();el('paper-search').focus();
  });
  el('paper-search').oninput=choices;
  el('picker-close').onclick=()=>picker.close();
  el('picker-form').onsubmit=e=>{
    e.preventDefault();
    command(async()=>{
      const dest=target(),keys=[...chosen];
      el('picker-form').inert=true;
      try {
        const papers=[];
        for(const key of keys) {
          const {item}=await api('/api/read/literature.detail?key='+encodeURIComponent(key));
          papers.push({key,title:item.title,creators:item.creators,year:item.year,DOI:item.DOI??''});
        }
        const receipt=await action('research.literature.add',{...dest,papers});
        picker.close();feedback('已加入文獻。',receipt.id,dest.id);
        await post('topic/'+dest.id+'/index',{});
      } finally {el('picker-form').inert=false;}
    });
  };
  el('retry').onclick=()=>command(async()=>{await post('topic/'+topic.id+'/index',{});await refresh();});
  form.onsubmit=e=>{
    e.preventDefault();
    if(kind.value==='ask' && !prompt.value.trim()) {prompt.setCustomValidity('請輸入問題。');prompt.reportValidity();return;}
    command(async()=>{
      await post('jobs',{topic:topic.id,kind:kind.value,scope:scope.value,engine:engine.value,prompt:prompt.value.trim()});
      await refresh();
    });
  };
  prompt.oninput=()=>prompt.setCustomValidity('');
  async function post(path,body) {
    try {return await api(root+path,body);}
    catch(e) {if(e.httpStatus===404) await refresh();throw e;}
  }
  async function removeJob(id) {
    const res=await fetch(root+'jobs/'+id,{method:'DELETE'});
    if(!res.ok) throw Object.assign(new Error(),await res.json(),{httpStatus:res.status});
    await refresh();
  }
  function jobRow(job) {
    const row=node('article'), heading=node('strong'),state=node('p'),coverage=node('small'),error=node('p');
    state.setAttribute('role','status');
    const tools=node('div',undefined,'research-tools'),draft=node('details'),summary=node('summary','開啟草稿');
    const save=button('存成筆記',()=>command(async()=>{
      const receipt=await post('jobs/'+job.id+'/save',{});
      save.disabled=true;setText(save,'已存成筆記');
      feedback('已存成筆記。',receipt.id,job.topic);
    }));
    const notice=node('p');
    notice.setAttribute('role','status');
    let fetching=false;
    draft.ontoggle=async()=>{
      if(!draft.open || fetching || draft.contains(save)) return;
      fetching=true;
      setText(notice,'正在讀取草稿…');
      try {
        const {result}=await api(root+'jobs/'+job.id);
        if(row.isConnected) {
          draft.append(node('h4',result.title),content(result,'h5'),save);
          notice.remove();
        }
      } catch {setText(notice,'草稿讀取失敗，重新展開可再試一次。');}
      finally {fetching=false;}
    };
    draft.append(summary,notice);tools.append(button('取消工作',()=>command(async()=>{await post('jobs/'+job.id+'/cancel',{});await refresh();})),
      button('刪除工作',()=>command(()=>removeJob(job.id))));
    row.append(heading,state,coverage,error,tools,draft);el('jobs').prepend(row);
    return {row,heading,state,coverage,error,tools,draft,save};
  }
  async function update(id,generation,signal) {
    const valid=()=>generation===epoch && visible() && topic.id===id;
    let data;
    try {data=await api(root+'topic/'+id,undefined,signal);}
    catch(e) {if(e.httpStatus!==404) throw e;data=null;}
    if(!valid()) return;
    overview=data;
    if(!data) picker.close();
    el('analysis').hidden=el('jobs-section').hidden=!data;
    setText(el('rag-state'),data?'':'需啟用文獻與 Agents 模組。');
    renderPapers();analysis();
    for(const [key,entry] of jobs) if(!data?.jobs.some(j=>j.id===key)) {entry.row.remove();jobs.delete(key);}
    for(const job of [...(data?.jobs || [])].reverse()) {
      let entry=jobs.get(job.id);
      if(!entry) {entry=jobRow(job);jobs.set(job.id,entry);}
      setText(entry.heading,kinds[job.kind]+' · '+engines[job.engine]+' · '+when.format(job.created));
      setText(entry.state,job.status==='queued' && job.stage==='answer'?'等待撰寫':jobStates[job.status]);setText(entry.error,job.error||'');
      entry.tools.children[0].hidden=!active(job);entry.tools.children[1].hidden=active(job);
      setText(entry.coverage,job.coverage.total?'涵蓋 '+job.coverage.included+'／'+job.coverage.total+' 篇':'');
      entry.draft.hidden=job.status!=='ready';
      setText(entry.save,job.receipt?'已存成筆記':'存成筆記');entry.save.disabled=!!job.receipt;
    }
    el('rag-problem').hidden=true;
  }
  function schedule(delay=3000) {
    clearTimeout(timer);
    if(visible() && (pending() || overview?.jobs.some(active))) timer=setTimeout(refresh,delay);
  }
  function refresh() {
    clearTimeout(timer);
    if(!visible()) return;
    if(loading) {again=true;return loading;}
    const generation=epoch;
    let delay=3000;
    controller=new AbortController();
    loading=update(topic.id,generation,controller.signal).catch(e=>{
      if(epoch===generation && visible()) problem(e);
      if(e.httpStatus===429) delay=6000;
    }).finally(()=>{
      loading=null;controller=null;
      if(again) {again=false;return refresh();}
      schedule(delay);
    });
    return loading;
  }
  function routeChanged() {
    epoch++;controller?.abort();clearTimeout(timer);
    if(!visible()) {picker.close();citation.close();return;}
    refresh();
  }
  window.addEventListener('hashchange',routeChanged);
  document.addEventListener('visibilitychange',()=>{if(document.hidden) {epoch++;controller?.abort();clearTimeout(timer);} else if(visible()) refresh();});
  return {show(t) {
    const changed=t?.id!==topic?.id;
    topic=t;epoch++;controller?.abort();clearTimeout(timer);
    if(changed || !t) {
      overview=null;jobs.clear();notes.clear();
      for(const id of ['papers','jobs','notes']) el(id).replaceChildren();
      picker.close();citation.close();prompt.value='';prompt.setCustomValidity('');
    }
    el('rag').hidden=!t;
    if(t) {
      el('analysis').hidden=el('jobs-section').hidden=!overview;
      renderNotes();renderPapers();analysis();refresh();
    }
  }};
}
