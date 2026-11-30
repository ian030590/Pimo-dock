import { node } from './problem.js';

export function markdown(text) {
  const root = node('div', undefined, 'agent-markdown');
  let block, fence, paragraph = [];
  function inline(el, value) {
    for (const part of value.split(/(\x60[^\x60\n]+\x60|\*\*[^*\n]+\*\*)/g)) {
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) el.append(node('strong',part.slice(2,-2)));
      else if (/^\x60[^\x60]+\x60$/.test(part)) el.append(node('code',part.slice(1,-1)));
      else el.append(part);
    }
  }
  function flush() {
    if (!paragraph.length) return;
    const p = node('p');
    inline(p, paragraph.join('\n'));
    root.append(p);
    paragraph = [];
  }
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\x60{3}/.test(line)) {
      flush();
      block = null;
      if (fence) { root.append(node('pre',fence.join('\n'))); fence = null; }
      else fence = [];
    } else if (fence) fence.push(line);
    else {
      const match = line.match(/^\s*([-*+]|\d+\.)\s+(.+)/);
      if (match) {
        flush();
        const tag = /^\d/.test(match[1]) ? 'ol' : 'ul';
        if (block?.localName !== tag) { block = node(tag); root.append(block); }
        const li = node('li');
        inline(li,match[2]);
        block.append(li);
      } else {
        block = null;
        if (line.trim()) paragraph.push(line);
        else flush();
      }
    }
  }
  flush();
  if (fence) root.append(node('pre',fence.join('\n')));
  return root;
}

export function answersFor(questions, selections) {
  const entries = [];
  for (const [i,q] of questions.entries()) {
    const { selected, other, typed } = selections[i];
    const labels = q.options.filter((_,n) => selected.has(n)).map(o => o.label);
    if (other && !typed.trim()) return null;
    if (other) labels.push(typed.trim());
    if (!labels.length) return null;
    entries.push([q.question, labels.join(', ')]);
  }
  return Object.fromEntries(entries);
}

export function requestText(tool, input) {
  if (typeof input === 'string') return input;
  if (typeof input?.command === 'string' && ['Bash','apply_patch'].includes(tool)) return input.command;
  if (tool === 'Edit' && typeof input?.old_string === 'string' && typeof input.new_string === 'string') {
    return [{text:input.file_path},
      ...input.old_string.split('\n').map(line => ({text:'- '+line, className:'agent-removed'})),
      ...input.new_string.split('\n').map(line => ({text:'+ '+line, className:'agent-added'}))];
  }
  if (tool === 'Write' && typeof input?.content === 'string') return input.file_path+'\n'+input.content;
  return JSON.stringify(input,null,2);
}

export function button(label, click, primary = false) {
  const b = node('button',label,primary ? 'button primary' : 'button');
  b.type = 'button';
  b.onclick = click;
  return b;
}

function questionForm(questions, send) {
  const form = node('div'), pages = [], selections = [];
  const submit = button('送出回答',() => send({ answers:answersFor(questions,selections) }),true);
  const update = () => { submit.disabled = !answersFor(questions,selections); };
  function selectPage(index) {
    pages.forEach((page,i) => { page.hidden = i !== index; });
    pages[index].querySelector('legend').focus();
  }
  questions.forEach((q,i) => {
    const page = node('fieldset'), title = node('legend',q.header);
    title.tabIndex = -1;
    pages.push(page);
    page.hidden = i !== 0;
    const choice = { selected:new Set(), other:false, typed:'' };
    selections.push(choice);
    page.append(title,node('p',q.question));
    if (questions.length > 1) page.append(node('small',(i+1)+' / '+questions.length));
    const field = node('input',undefined,'agent-other');
    field.setAttribute('aria-label','其他回答');
    field.placeholder = '輸入其他回答';
    field.hidden = true;
    field.oninput = () => { choice.typed = field.value; update(); };
    const options = [...q.options,{label:'其他'}];
    for (const [n,opt] of options.entries()) {
      const label = node('label',undefined,'agent-choice'), input = node('input'), caption = node('span');
      input.type = q.multiSelect ? 'checkbox' : 'radio';
      input.name = 'question-'+i;
      caption.append(node('strong',opt.label));
      if (opt.description) caption.append(node('small',opt.description));
      label.append(input,caption);
      page.append(label);
      const other = n === q.options.length;
      input.onchange = () => {
        if (!q.multiSelect) { choice.selected.clear(); choice.other = false; }
        if (other) choice.other = input.checked;
        else if (input.checked) choice.selected.add(n);
        else choice.selected.delete(n);
        field.hidden = !choice.other;
        if (other && choice.other) field.focus();
        update();
      };
    }
    page.append(field);
    if (i+1 < questions.length) page.append(button('下一題',() => selectPage(i+1),true));
    else page.append(submit);
    if (i) page.append(button('上一題',() => selectPage(i-1)));
    form.append(page);
  });
  update();
  return form;
}

export function replyCard(prompt, send, terminal) {
  const card = node('fieldset',undefined,'agent-reply'), {kind,data} = prompt;
  const decide = (label,decision,primary) => button(label,() => send({decision}),primary);
  function feedback(label,submitLabel,decision) {
    const field = node('textarea'), wrap = node('div'), submit = button(submitLabel,() => send({decision,message:field.value.trim()}));
    field.setAttribute('aria-label',label);
    field.maxLength = 32000;
    field.oninput = () => { submit.disabled = !field.value.trim(); };
    submit.disabled = true;
    wrap.append(field,submit);
    wrap.hidden = true;
    const reveal = button(label,() => { wrap.hidden = false; field.focus(); });
    reveal.classList.add('agent-text-action');
    card.append(reveal,wrap);
  }
  if (kind === 'permission') {
    const tools = {Bash:'執行指令',Edit:'修改檔案',Write:'修改檔案',MultiEdit:'修改檔案',apply_patch:'修改檔案',WebFetch:'讀取網頁',WebSearch:'搜尋網路'};
    const name = Object.hasOwn(tools,data.tool) ? tools[data.tool] : '使用 '+data.tool.replace(/^mcp__(.+?)__(.+)$/,'$1 的 $2');
    const request = node('pre',undefined,'agent-request');
    const content = requestText(data.tool,data.input);
    if (Array.isArray(content)) {
      for (const line of content) request.append(node('span',line.text,line.className));
    } else request.textContent = content;
    card.append(node('h3',(data.agent === 'claude' ? 'Claude Code' : 'Codex')+' 想'+name),request);
    if (data.description) card.append(node('small','Agent 的說明','agent-description'),node('p',data.description));
    card.append(decide('允許','allow',true));
    if (data.agent === 'claude' && data.canAlways) card.append(decide('這次聊天都允許','allow_session'));
    card.append(decide('拒絕','deny'));
    feedback('拒絕並說明…','送出拒絕','deny');
    const onMac = decide('改在代理主機上回答','terminal');
    onMac.classList.add('agent-text-action');
    card.append(onMac);
  } else if (kind === 'question') card.append(node('h3','回答提問'),questionForm(data.questions,send));
  else if (kind === 'plan') {
    const plan = markdown(data.plan);
    plan.classList.add('agent-plan');
    const expand = button('展開全文',() => {
      const open = plan.classList.toggle('expanded');
      expand.textContent = open ? '收合全文' : '展開全文';
      expand.setAttribute('aria-expanded',String(open));
    });
    expand.classList.add('agent-text-action');
    expand.setAttribute('aria-expanded','false');
    card.append(node('h3','Agent 提出了計畫'),plan,expand,decide('核准，自動接受編輯','approve_edits',true),decide('核准，每次都問','approve_ask'));
    feedback('要修改…','送出修改意見','revise');
  } else card.append(node('h3','Agent 需要你操作'),node('p',data.message),terminal(),node('small','完成後 Agent 會自動繼續'));
  return card;
}

export function thumbnail(id) {
  const link = node('a'), img = node('img');
  link.href = '/api/agent-chat/images/'+encodeURIComponent(id);
  link.target = '_blank';
  link.rel = 'noopener';
  img.alt = '附圖';
  img.width = img.height = 64;
  img.loading = 'lazy';
  img.onerror = () => link.replaceWith(node('small','圖片已刪除'));
  link.append(img);
  img.src = link.href;
  return link;
}

async function jpeg(file) {
  const image = await createImageBitmap(file);
  try {
    const scale = Math.min(1,2000/Math.max(image.width,image.height));
    const canvas = node('canvas');
    canvas.width = Math.max(1,Math.round(image.width*scale));
    canvas.height = Math.max(1,Math.round(image.height*scale));
    canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);
    return await new Promise((resolve,reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(Error()),'image/jpeg',.85));
  } finally {
    image.close();
  }
}

export function attachments(icon) {
  const entries = [], strip = node('div',undefined,'agent-images'), picker = node('input');
  const error = node('small'), attach = button('',() => picker.click());
  attach.append(icon.cloneNode(true));
  attach.setAttribute('aria-label','附加圖片');
  error.setAttribute('role','status');
  picker.type = 'file';
  picker.accept = 'image/*';
  picker.hidden = picker.multiple = true;
  const view = {strip,attach,picker,error,disabled:false,changed:()=>{},
    ids:() => entries.map(e => e.id).filter(Boolean),
    ready:text => entries.every(e => e.id) && !!(text.trim() || entries.length),
    clear(ids) {
      for (const entry of [...entries]) if (!ids || ids.includes(entry.id)) entries.splice(entries.indexOf(entry),1);
      error.textContent = '';
      render();
    }};
  function render() {
    attach.disabled = view.disabled || entries.length >= 4;
    strip.replaceChildren();
    for (const entry of entries) {
      const tile = node('span'), remove = button('×',() => { entries.splice(entries.indexOf(entry),1); render(); });
      remove.setAttribute('aria-label','移除圖片');
      tile.append(entry.id ? thumbnail(entry.id) : node('small','上傳中…'),remove);
      strip.append(tile);
    }
    view.changed();
  }
  picker.onchange = async () => {
    const selected = [...picker.files].slice(0,4-entries.length).map(file => ({file}));
    picker.value = '';
    entries.push(...selected);
    error.textContent = '';
    render();
    for (const entry of selected) {
      if (!entries.includes(entry)) continue;
      try {
        const response = await fetch('/api/agent-chat/images',{method:'POST',headers:{'Content-Type':'image/jpeg'},body:await jpeg(entry.file)});
        if (!response.ok) throw Error();
        entry.id = (await response.json()).id;
        delete entry.file;
      } catch {
        if (entries.includes(entry)) {
          entries.splice(entries.indexOf(entry),1);
          error.textContent = '圖片上傳失敗，請再試一次。';
        }
      }
      render();
    }
  };
  view.render = render;
  return view;
}
