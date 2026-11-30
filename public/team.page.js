import { node } from './problem.js';

const marks = { 順利:'○', 有風險:'△', 卡住:'■', 完成:'✓' };
const target = row => ({ id:row.id, updated:row.updated });
export function setup({ $, api, command, action, undoAction }) {
  const board = $('team-board'), history = $('team-history'), dialog = $('team-dialog'), form = $('team-form');
  const fields = $('team-fields'), controls = $('team-controls');
  let selected, today, undoId, baseline, signature, focusHistory;
  const fetchRead = (name,input = {}) => api('/api/read/team.' + name + '?' + new URLSearchParams(input));
  function button(label,click) {
    const b = node('button',label,'button');
    b.type = 'button';
    b.onclick = click;
    return b;
  }
  const values = () => Object.fromEntries(new FormData(form));
  const discard = () => baseline === JSON.stringify(values()) || confirm('放棄目前編輯的內容？');
  dialog.oncancel = event => { if (!discard()) event.preventDefault(); };
  function field(label,name,value,type = 'text',required = true) {
    const wrap = node('label',label);
    const el = node(['textarea','select'].includes(type) ? type : 'input');
    el.name = name;
    if (el.tagName === 'INPUT') el.type = type;
    if (type === 'select') {
      if (!required) el.add(new Option('沿用原狀態',''));
      for (const status of Object.keys(marks)) el.add(new Option(status,status));
    }
    if (type === 'number') { el.min = 0; el.max = 100; el.step = 1; }
    if (type === 'text') el.maxLength = 160;
    if (type === 'textarea') { el.maxLength = 24000; el.rows = 4; }
    el.required = required;
    el.value = value ?? '';
    wrap.append(el);
    fields.append(wrap);
    return el;
  }
  function feedback(text,id) {
    undoId = id;
    $('team-feedback').hidden = false;
    $('team-feedback').firstElementChild.textContent = text;
    $('team-undo').hidden = !id;
    (id ? $('team-undo') : $('team-new')).focus();
  }
  function write(name,input,message) {
    command(async () => {
      form.inert = true;
      try {
        const receipt = await action('team.'+name,input);
        dialog.close();
        feedback(message,receipt.id);
      } finally { form.inert = false; }
    });
  }
  function editor(title,build,submit,saveLabel = '儲存') {
    $('team-heading').textContent = title;
    fields.replaceChildren();
    controls.replaceChildren(node('button',saveLabel,'button primary'),button('取消',() => { if (discard()) dialog.close(); }));
    form.querySelector('.problem').hidden = true;
    build();
    baseline = JSON.stringify(values());
    form.onsubmit = event => { event.preventDefault(); submit(values()); };
    dialog.showModal();
    fields.querySelector('input,select,textarea')?.focus();
  }
  function extra(label,fn) {
    const b = button(label,() => { if (discard()) fn(); });
    controls.append(b);
    return b;
  }
  function editTeam(team) {
    editor(team ? '管理團隊' : '新增團隊',() => {
      field('團隊名稱','name',team?.name);
      field('備註','note',team?.note,'textarea',false);
      if (!team) return;
      extra(team.archived ? '取消封存' : '封存團隊',() =>
        write('archive',{ ...target(team),archived:!team.archived },team.archived ? '已取消封存。' : '已封存團隊。'));
      const remove = extra('刪除團隊',() => write('delete',target(team),'已刪除團隊。'));
      remove.disabled = !!team.workstreams.length;
      if (remove.disabled) controls.append(node('p','請先刪除團隊內的工作項目。'));
    },v => write(team ? 'edit' : 'create',{ ...team && target(team),...v },'已儲存團隊。'));
  }
  function editStream(team,row) {
    editor(row ? '編輯工作項目' : '新增工作項目',() => {
      field('項目名稱','title',row?.title);
      field('負責人','owner',row?.owner);
      field('目標日期','target',row?.target,'date',false);
      if (row) extra('刪除項目及歷程',() => write('workstream.delete',target(row),'已刪除工作項目及歷程。'));
      else {
        field('起始狀態','status','順利','select');
        field('起始進度（%）','percent',0,'number');
      }
    },v => write('workstream.'+(row ? 'edit' : 'create'),{ ...v,target:v.target || null,
      ...row ? target(row) : { team:team.id,percent:Number(v.percent) } },'已儲存工作項目。'));
  }
  function editUpdate(stream,row) {
    editor(row ? '編輯進度更新' : '新增進度更新',() => {
      field('更新日期','date',row?.date ?? today,'date');
      field('更新內容','text',row?.text,'textarea');
      field('狀態變更','status',row?.status,'select',false);
      field('進度（%，留空沿用）','percent',row?.percent,'number',false);
      if (row) extra('刪除更新',() => write('update.delete',target(row),'已刪除進度更新。'));
    },v => write('update.'+(row ? 'edit' : 'post'),{ ...v,status:v.status || null,percent:v.percent === '' ? null : Number(v.percent),
      ...row ? target(row) : { workstream:stream.id,updated:stream.updated } },'已儲存進度更新。'));
  }
  function report(team) {
    editor(team.name+'週報',() => {
      const from = field('起始日期','from',new Date(Date.parse(today)-6*86400000).toISOString().slice(0,10),'date');
      const to = field('結束日期','to',today,'date');
      from.oninput = () => { to.min = from.value; };
      from.oninput();
    },v => command(async () => {
      const { markdown } = await fetchRead('export',{ id:team.id,...v });
      const link = node('a');
      link.href = URL.createObjectURL(new Blob([markdown],{ type:'text/markdown;charset=utf-8' }));
      link.download = team.name+'週報-'+v.to+'.md';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href),1000);
      dialog.close();
    }),'匯出 Markdown');
  }
  $('team-new').onclick = () => editTeam();
  $('team-undo').onclick = () => command(async () => { await undoAction(undoId); feedback('已復原。'); });
  return {
    async read() {
      const data = await fetchRead('overview');
      const stream = data.teams.flatMap(t => t.workstreams).find(s => s.id === selected);
      return { ...data,stream,history:stream ? await fetchRead('history',{ id:stream.id }) : [] };
    },
    render(data) {
      $('team-state').hidden = !!data;
      $('team-state').textContent = data ? '' : '團隊進度模組已停用。';
      $('team-work').hidden = !data;
      const current = JSON.stringify(data);
      if (signature === current) return;
      signature = current;
      board.replaceChildren();
      history.replaceChildren();
      if (!data) { if (dialog.open) dialog.close(); selected = undefined; return; }
      today = data.today;
      selected = data.stream?.id;
      if (!data.teams.length) board.append(node('p','目前沒有進行中的團隊。'));
      for (const team of data.teams) {
        const group = node('article');
        group.append(node('h2',team.name),node('small',Object.entries(team.counts).map(([s,n]) => s+' '+n).join(' · ')));
        if (team.note) group.append(node('p',team.note));
        for (const s of team.workstreams) {
          const b = button(s.title,() => command(async () => { selected = s.id; focusHistory = true; }));
          b.classList.add('stream');
          b.setAttribute('aria-current',String(s.id === selected));
          b.append(node('small',[marks[s.status]+' '+s.status,s.percent+'%',s.owner,...s.stale ? ['◷ 過期未更新'] : []].join(' · ')));
          group.append(b);
        }
        if (!team.workstreams.length) group.append(node('p','尚無工作項目。'));
        group.append(button('新增工作項目',() => editStream(team)),button('管理團隊',() => editTeam(team)),button('匯出週報',() => report(team)));
        board.append(group);
      }
      if (data.archived.length) board.append(node('h2','已封存團隊'));
      for (const t of data.archived) board.append(button(t.name,() => command(async () => editTeam(await fetchRead('detail',{id:t.id})))));
      const s = data.stream;
      if (!s) return;
      const heading = node('h2',s.title);
      heading.tabIndex = -1;
      history.append(heading,node('p',[s.owner,s.status,s.percent+'%',s.target && '目標 '+s.target].filter(Boolean).join(' · ')),
        button('＋ 進度更新',() => editUpdate(s)),button('編輯工作項目',() => editStream(null,s)));
      for (const row of data.history) {
        const entry = node('article');
        entry.append(node('h3',row.date),node('p',row.text));
        const changes = [];
        if (row.before.status !== row.after.status) changes.push(row.before.status+' → '+row.after.status);
        if (row.before.percent !== row.after.percent) changes.push(row.before.percent+'% → '+row.after.percent+'%');
        if (changes.length) entry.append(node('small',changes.join(' · ')));
        entry.append(button('編輯更新',() => editUpdate(s,row)));
        history.append(entry);
      }
      if (!data.history.length) history.append(node('p','尚無進度更新。'));
      if (focusHistory) { focusHistory = false; heading.focus(); }
    }
  };
}
