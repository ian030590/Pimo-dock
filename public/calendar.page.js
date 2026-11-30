import { taipeiDay } from './audit.js';
import { node } from './problem.js';

const today = () => taipeiDay.format(new Date());
const weekday = s => new Date(s).getUTCDay();
const shift = (s, days) => new Date(Date.parse(s) + days * 86400000).toISOString().slice(0,10);
const weekdays = [...'日一二三四五六'];

export function setup({ $, api, command, action, undoAction, announce }) {
  const get = id => $('calendar-' + id);
  const form = get('form'), sheet = get('sheet'), fields = form.elements;
  let day = today(), data, selected, initial, undoId;
  function read() {
    const first = day.slice(0,7)+'-01';
    const from = shift(first,-weekday(first));
    return api('/api/read/calendar.range?from='+from+'&to='+shift(from,41));
  }
  function agendaFor(date) {
    return data.filter(o => o.start.slice(0,10) <= date && o.end.slice(0,10) >= date &&
      (o.event.allDay || o.end !== date+'T00:00' || o.start === o.end));
  }
  function draw() {
    if (!data) return;
    const focus = document.activeElement?.dataset;
    const now = today(), first = day.slice(0,7)+'-01';
    const start = shift(first,-weekday(first));
    get('month').textContent = day.slice(0,4)+' 年 '+Number(day.slice(5,7))+' 月';
    get('day').textContent = Number(day.slice(5,7))+' 月 '+Number(day.slice(8))+' 日（'+weekdays[weekday(day)]+'）';
    const grid = get('grid');
    grid.replaceChildren(...weekdays.map(w => node('span',w)));
    for (let i=0; i<42; i++) {
      const date = shift(start,i), events = agendaFor(date);
      const button = node('button',undefined,date.slice(0,7) === day.slice(0,7) ? '' : 'month-outside');
      button.append(node('span',String(Number(date.slice(8))),'month-number'));
      button.dataset.date = date;
      button.setAttribute('aria-label',date+(date===now ? ' 今天' : '')+'，'+events.length+' 筆行程');
      button.setAttribute('aria-pressed',String(date === day));
      if (date === now) button.setAttribute('aria-current','date');
      for (const o of events.slice(0,2)) button.append(node('span',o.event.title,'month-chip'));
      if (events.length > 2) button.append(node('span','+'+(events.length-2),'month-more'));
      button.onclick = () => select(date);
      grid.append(button);
    }
    const agenda = get('agenda');
    agenda.replaceChildren();
    for (const o of agendaFor(day)) {
      const button = node('button',o.event.title,'button');
      const same = o.start.slice(0,10) === o.end.slice(0,10);
      const when = same ? (o.event.allDay ? '全天' : o.start.slice(11)+' 至 '+o.end.slice(11)) :
        [o.start,o.end].map(s => s.replace('T',' ')).join(' 至 ');
      button.prepend(node('small',when));
      if (o.event.location) button.append(node('small',o.event.location));
      button.dataset.occurrence = o.event.id+'_'+o.start;
      button.onclick = () => open(o.event);
      agenda.append(button);
    }
    if (!agenda.childElementCount) agenda.append(node('p','當天沒有行程。'));
    if (focus?.date) grid.querySelector('[data-date="'+day+'"]')?.focus({ preventScroll:true });
    if (focus?.occurrence) agenda.querySelector('[data-occurrence="'+focus.occurrence+'"]')?.focus({ preventScroll:true });
  }
  function select(date) {
    if (date.slice(0,7) === day.slice(0,7)) { day = date; draw(); }
    else command(async () => { day = date; });
  }
  function move(direction) {
    const month = new Date(day.slice(0,7)+'-01');
    month.setUTCMonth(month.getUTCMonth()+direction);
    const first = month.toISOString().slice(0,10);
    month.setUTCMonth(month.getUTCMonth()+1,0);
    select(shift(first,Math.min(Number(day.slice(8)),month.getUTCDate())-1));
  }
  get('prev').onclick = () => move(-1);
  get('next').onclick = () => move(1);
  get('today').onclick = () => select(today());
  function input() {
    return { title: fields.title.value, allDay: fields.allDay.checked, start: fields.start.value,
      end: fields.end.value, location: fields.location.value, note: fields.note.value, repeat: fields.repeat.value,
      until: fields.repeat.value === 'none' ? null : fields.until.value || null };
  }
  function limits() {
    fields.end.min = fields.start.value;
    fields.until.min = fields.start.value.slice(0,10);
    get('until').hidden = fields.until.disabled = fields.repeat.value === 'none';
    get('zone').hidden = fields.allDay.checked;
  }
  function types() {
    const allDay = fields.allDay.checked;
    for (const [field,hour] of [[fields.start,'09:00'],[fields.end,'10:00']]) {
      const value = field.value;
      field.type = allDay ? 'date' : 'datetime-local';
      field.value = allDay ? value.slice(0,10) : value.length === 10 ? value+'T'+hour : value;
    }
    limits();
  }
  fields.allDay.onchange = types;
  fields.start.oninput = fields.repeat.onchange = limits;
  function open(event) {
    selected = event;
    form.reset();
    fields.allDay.checked = event?.allDay ?? true;
    types();
    for (const key of ['title','location','note','until']) fields[key].value = event?.[key] ?? '';
    fields.start.value = event?.start ?? day;
    fields.end.value = event?.end ?? day;
    fields.repeat.value = event?.repeat ?? 'none';
    limits();
    initial = JSON.stringify(input());
    get('series').hidden = !event || event.repeat === 'none';
    get('delete').hidden = !event;
    get('heading').textContent = event ? '編輯行程' : '新增行程';
    sheet.querySelector('.problem').hidden = true;
    sheet.showModal();
    fields.title.focus();
  }
  function close() {
    if (!form.inert && (initial === JSON.stringify(input()) || confirm('放棄目前編輯的內容？'))) sheet.close();
  }
  sheet.oncancel = e => { e.preventDefault(); close(); };
  get('cancel').onclick = close;
  get('new').onclick = () => open();
  function feedback(message,id) {
    undoId = id;
    get('feedback').hidden = false;
    get('feedback').firstElementChild.textContent = message;
    get('undo').hidden = !id;
    (id ? get('undo') : get('new')).focus();
    announce(message);
  }
  function save(remove) {
    command(async () => {
      form.inert = true;
      try {
        const target = selected ? { id:selected.id, updated:selected.updated } : {};
        const receipt = await action('calendar.'+(remove ? 'delete' : selected ? 'edit' : 'create'),
          remove ? target : { ...target,...input() });
        sheet.close();
        feedback(remove ? '已刪除行程。' : '已儲存行程。',receipt.id);
      } finally { form.inert = false; }
    });
  }
  form.onsubmit = e => { e.preventDefault(); save(false); };
  get('delete').onclick = () => save(true);
  get('undo').onclick = () => command(async () => { await undoAction(undoId); feedback('已復原。'); });
  get('export').onclick = () => command(async () => {
    const { ics } = await api('/api/read/calendar.export');
    const link = node('a');
    link.href = URL.createObjectURL(new Blob([ics], { type:'text/calendar;charset=utf-8' }));
    link.download = '日曆.ics';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href),1000);
  });
  return { read, render(rows) {
    data = rows;
    get('state').hidden = !!rows;
    get('state').textContent = rows ? '' : '日曆模組已停用。';
    get('new').hidden = get('work').hidden = !rows;
    if (!rows && sheet.open) sheet.close();
    draw();
  } };
}
