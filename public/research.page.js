import { researchRag } from './research-rag.page.js';
import { node } from './problem.js';

const statuses = ['進行中', '暫停', '完成'];
const marks = ['未評估', '可信', '存疑'];
const date = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei' });
const names = { topic: '主題', source: '來源', finding: '研究發現', note: '筆記' };
export function setup({ $, api, command, action, undoAction, announce }) {
  const el = id => $('research-' + id);
  const dialog = el('dialog'), form = el('form'), fields = el('fields'), detail = el('question');
  let topics = [], current, selected, baseline, submit, undo, focusDetail, initialized = false;
  const readTopic = (name, id) => api('/api/read/research.' + name + '?id=' + encodeURIComponent(id));
  function button(label, fn) {
    const b = node('button', label, 'button');
    b.type = 'button';
    b.onclick = fn;
    return b;
  }
  function rows() {
    const q = el('search').value.trim().toLowerCase(), status = el('status').value;
    const visible = topics.filter(t => (!status || t.status === status) &&
      [t.title, t.question, t.conclusion, ...t.tags].some(text => text.toLowerCase().includes(q)));
    el('list').replaceChildren(...visible.map(t => {
      const b = button(t.title, () => command(() => { selected = t.id; focusDetail = true; }));
      b.append(node('small', t.status + ' · ' + t.sourceCount + ' 筆來源 · ' + t.findingCount + ' 則發現'));
      if (selected === t.id) b.setAttribute('aria-current', 'true');
      const li = node('li');
      li.append(b);
      return li;
    }));
    el('empty').textContent = visible.length ? '' : topics.length ? '找不到符合的主題。' : '目前沒有研究主題。';
  }
  function feedback(message, id, topicId) {
    undo = { id, topicId };
    el('feedback').hidden = false;
    el('feedback').firstElementChild.textContent = message;
    el('undo').hidden = !id;
    if (id) el('undo').focus();
  }
  function write(name, input) {
    command(async () => {
      form.inert = true;
      try {
        const receipt = await action('research.' + name, input);
        if (dialog.open) dialog.close();
        selected = name === 'topic.delete' ? undefined : receipt.result.id;
        feedback(name.endsWith('.delete') ? '已刪除。' : '已儲存。', receipt.id, receipt.result.id);
      } finally { form.inert = false; }
    });
  }
  const fingerprint = () => JSON.stringify([...new FormData(form)]);
  function edit(kind, record) {
    const target = current && { id: current.id, updated: current.updated };
    fields.replaceChildren();
    dialog.querySelector('.problem').hidden = true;
    function field(key, label, type, limit, required = false, options) {
      const control = node(type === 'select' || type === 'textarea' ? type : 'input');
      control.name = key;
      if (control.tagName === 'INPUT') control.type = type;
      if (limit) control.maxLength = limit;
      if (options) for (const value of options) control.add(new Option(value, value));
      control.required = required;
      control.value = key === 'tags' ? record?.tags.join('，') ?? '' : record?.[key] ?? options?.[0] ?? '';
      const wrapper = node('label', label);
      wrapper.append(control);
      fields.append(wrapper);
    }
    if (kind !== 'finding') field('title', '標題', 'text', 160, true);
    if (kind === 'note') {
      record.sections.forEach((section,i) => section.items.forEach((item,j) => {
        const key = 'item-' + i + '-' + j;
        field(key, section.heading + ' · ' + (j+1), 'textarea', 8000, true);
        form.elements.namedItem(key).value = item.text;
      }));
    } else if (kind === 'topic') {
      field('question', '研究問題或目標', 'textarea', 12000, true);
      field('status', '狀態', 'select', null, true, statuses);
      field('tags', '標籤（以逗號分隔）', 'text');
      field('conclusion', '結論（選填）', 'textarea', 12000);
    } else if (kind === 'source') {
      field('url', '網址（選填）', 'url', 2048);
      field('author', '作者或網站（選填）', 'text', 160);
      field('summary', '摘要或摘錄', 'textarea', 4000);
      field('reliability', '可信度', 'select', null, true, marks);
    } else {
      field('text', '發現內容', 'textarea', 12000, true);
      if (current.sources.length) {
        const choices = node('fieldset');
        choices.append(node('legend', '引用來源（可複選）'));
        for (const s of current.sources) {
          const check = node('input'), label = node('label');
          Object.assign(check, { type: 'checkbox', name: 'sourceIds', value: s.id, checked: !!record?.sourceIds.includes(s.id) });
          label.append(check, s.title);
          choices.append(label);
        }
        fields.append(choices);
      }
    }
    submit = () => {
      const values = new FormData(form), input = Object.fromEntries(values);
      if (kind === 'note') {
        write('note.edit', {...target, childId: record.id, title:input.title,
          texts:record.sections.map((section,i)=>section.items.map((_,j)=>values.get('item-'+i+'-'+j)))});
        return;
      }
      if (kind === 'topic') input.tags = input.tags.split(/[,，]/).map(s => s.trim()).filter(Boolean);
      if (kind === 'finding') input.sourceIds = values.getAll('sourceIds');
      if (kind !== 'topic' || record) Object.assign(input, target);
      if (kind !== 'topic' && record) input.childId = record.id;
      write(kind + '.' + (record ? 'edit' : kind === 'topic' ? 'create' : 'add'), input);
    };
    el('heading').textContent = (record ? '編輯' : '新增') + names[kind];
    baseline = fingerprint();
    dialog.showModal();
    fields.querySelector('input,textarea').focus();
  }
  const rag = researchRag({ el, api, action, command, feedback, button, edit, write });
  function draw(t) {
    const sources=el('sources');
    sources.replaceChildren();
    rag.show(t);
    const heading=el('topic-title');
    heading.textContent=t?.title ?? '';
    heading.hidden=!t;
    detail.replaceChildren(heading);
    el('work').toggleAttribute('data-detail', !!t);
    if (!t) { if (topics.length) detail.append(node('p', '選取主題以查看研究內容。')); return; }
    const back = button('返回主題清單', () => { selected = undefined; current = undefined; draw(); rows(); el('search').focus(); });
    back.classList.add('research-back');
    detail.prepend(back);
    function controls(kind, record) {
      const target = { id: t.id, updated: t.updated };
      if (kind !== 'topic') target.childId = record.id;
      return [button('編輯' + names[kind], () => edit(kind, record)), button('刪除' + names[kind], () => write(kind + '.delete', target))];
    }
    const topicTools=node('div',undefined,'research-tools');
    detail.append(node('small', [t.status, ...t.tags, date.format(t.updated) + ' 更新'].join(' · ')),
      node('h3', '研究問題'), node('p', t.question), topicTools);
    topicTools.append(...controls('topic', t), button('匯出 Markdown', () => command(async () => {
        const { markdown } = await readTopic('export', t.id);
        const a = node('a');
        a.href = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
        a.download = t.title + '.md';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      })));
    sources.append(node('h3', '來源'), button('新增來源', () => edit('source')));
    for (const [i, s] of t.sources.entries()) {
      const article = node('article'), title = node(s.url ? 'a' : 'strong', '[' + (i + 1) + '] ' + s.title);
      if (s.url) Object.assign(title, { href: s.url, target: '_blank', rel: 'noopener noreferrer' });
      article.append(title, node('small', [s.author, s.reliability, date.format(s.added)].filter(Boolean).join(' · ')));
      if (s.summary) article.append(node('p', s.summary));
      article.append(...controls('source', s));
      sources.append(article);
    }
    sources.append(node('h3', '研究發現'), button('新增研究發現', () => edit('finding')));
    for (const f of t.findings) {
      const article = node('article');
      const citations = f.sourceIds.map(id => '[' + (t.sources.findIndex(s => s.id === id) + 1) + ']');
      article.append(node('p', [f.text, ...citations].join(' ')), ...controls('finding', f));
      sources.append(article);
    }
    sources.append(node('h3', '結論'));
    if (t.conclusion) sources.append(node('p', t.conclusion));
    if (focusDetail) heading.focus();
    focusDetail = false;
  }
  el('new').onclick = () => edit('topic');
  el('search').oninput = el('status').onchange = rows;
  form.onsubmit = e => { e.preventDefault(); submit(); };
  const discard = () => fingerprint() === baseline || confirm('放棄目前編輯的內容？');
  el('cancel').onclick = () => { if (discard()) dialog.close(); };
  dialog.oncancel = e => { if (!discard()) e.preventDefault(); };
  el('undo').onclick = () => command(async () => {
    await undoAction(undo.id);
    selected = undo.topicId;
    feedback('已復原。');
    announce('已復原。');
    el('new').focus();
  });
  return {
    async read() {
      const list = await api('/api/read/research.list');
      const key = selected;
      const topic = list.some(t => t.id === key) ? await readTopic('detail', key) : null;
      return { list, topic, key };
    },
    render(data) {
      el('state').hidden = !!data;
      el('state').textContent = data ? '' : '研究模組已停用。';
      el('work').hidden = !data;
      if (!data && dialog.open) dialog.close();
      if (data && data.key !== selected) return;
      const next = data?.topic ?? null, list = data?.list ?? [];
      const redraw = current?.id !== next?.id || current?.updated !== next?.updated;
      const relist = !initialized || redraw || JSON.stringify(topics) !== JSON.stringify(list);
      initialized = !!data;
      current = next;
      selected = next?.id;
      topics = list;
      if (relist) rows();
      if (redraw || focusDetail || (relist && !next)) draw(next);
    }
  };
}
