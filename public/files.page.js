import { node } from './problem.js';

const kinds = ['Google Drive', 'Dropbox', 'pCloud', 'NAS', '本機', '其他'];
const date = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei' });
export function setup({ $, api, command, action, undoAction, announce }) {
  const el = id => $('files-' + id);
  const sheet = el('sheet'), form = el('form'), filter = el('filter'), list = el('list');
  let entries = [], selected, baseline, kind = '', undoId, initialized = false;
  for (const k of kinds) form.elements.kind.add(new Option(k, k));
  const fingerprint = () => JSON.stringify([...new FormData(form)]);
  const discard = () => fingerprint() === baseline || confirm('放棄目前編輯的內容？');
  function open(entry) {
    selected = entry;
    for (const key of ['name', 'kind', 'path', 'collection', 'note'])
      form.elements[key].value = entry?.[key] ?? (key === 'kind' ? kind || kinds[0] : '');
    form.elements.tags.value = entry?.tags.join('，') ?? '';
    form.elements.starred.checked = !!entry?.starred;
    el('heading').textContent = entry ? '編輯檔案位置' : '新增檔案位置';
    el('delete').hidden = !entry;
    sheet.querySelector('.problem').hidden = true;
    baseline = fingerprint();
    sheet.showModal();
    form.elements.name.focus();
  }
  function button(label, fn) {
    const b = node('button', label, 'button');
    b.onclick = fn;
    return b;
  }
  function feedback(message, id) {
    undoId = id;
    el('feedback').hidden = false;
    el('feedback').firstElementChild.textContent = message;
    el('undo').hidden = !id;
    if (id) el('undo').focus();
  }
  function write(name, input, message) {
    command(async () => {
      form.inert = true;
      try {
        const receipt = await action('files.' + name, input);
        if (sheet.open) sheet.close();
        feedback(message, receipt.id);
      } finally { form.inert = false; }
    });
  }
  const target = entry => ({ id: entry.id, updated: entry.updated });
  function row(entry) {
    const li = node('li'), info = node('div'), destination = node('div'), tools = node('div', undefined, 'files-tools');
    info.append(node('strong', entry.name), node('small', [entry.kind, ...entry.tags, date.format(entry.updated)].join(' · ')));
    if (entry.note) info.append(node('span', entry.note));
    if (/^https?:\/\//i.test(entry.path) && URL.canParse(entry.path)) {
      const link = node('a', entry.path);
      link.href = entry.path;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      destination.append(link);
    } else {
      const status = node('small');
      status.setAttribute('role', 'status');
      destination.append(node('code', entry.path), button('複製', async () => {
        try { await navigator.clipboard.writeText(entry.path); status.textContent = '已複製路徑。'; }
        catch { status.textContent = '請選取路徑，手動複製。'; }
      }), status);
    }
    const star = button(entry.starred ? '已加星號' : '加星號', () =>
      write('toggle', target(entry), entry.starred ? '已移除星號。' : '已加上星號。'));
    star.setAttribute('aria-pressed', String(entry.starred));
    tools.append(star, button('編輯', () => open(entry)));
    li.append(info, destination, tools);
    return li;
  }
  function rows() {
    const q = el('search').value.trim().toLowerCase();
    const collection = filter.selectedOptions[0]?.dataset.collection;
    const visible = entries.filter(e => (!kind || e.kind === kind) &&
      (collection === undefined || e.collection === collection) &&
      [e.name, e.path, ...e.tags, e.note].some(s => s.toLowerCase().includes(q)));
    list.replaceChildren();
    for (const [name, group] of Object.entries(Object.groupBy(visible, e => e.collection))) {
      const ul = node('ul');
      ul.append(...group.map(row));
      list.append(node('h2', name || '未分類'), ul);
    }
    el('empty').textContent = visible.length ? '' : entries.length ? '找不到符合的檔案位置。' : '目前沒有檔案位置。';
  }
  el('search').oninput = filter.onchange = rows;
  el('new').onclick = () => open();
  el('cancel').onclick = () => { if (discard()) sheet.close(); };
  sheet.oncancel = e => { if (!discard()) e.preventDefault(); };
  form.onsubmit = e => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    write(selected ? 'edit' : 'create', { ...data, ...(selected ? target(selected) : {}),
      tags: data.tags.split(/[,，]/).map(t => t.trim()).filter(Boolean), starred: form.elements.starred.checked }, '已儲存檔案位置。');
  };
  el('delete').onclick = () => { if (discard()) write('delete', target(selected), '已刪除檔案位置。'); };
  el('undo').onclick = () => command(async () => {
    await undoAction(undoId);
    feedback('已復原。');
    el('new').focus();
  });
  el('export').onclick = () => command(async () => {
    const { csv } = await api('/api/read/files.export');
    const link = node('a');
    link.href = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
    link.download = '檔案位置.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    announce('已匯出檔案位置。');
  });
  return {
    read: () => api('/api/read/files.list'),
    render(data) {
      el('state').hidden = !!data;
      el('state').textContent = data ? '' : '檔案模組已停用。';
      el('work').hidden = !data;
      if (!data && sheet.open) sheet.close();
      // Keep keyboard focus and selected path text across the shell's periodic refresh.
      if (initialized && data?.length === entries.length &&
          data.every((e, i) => e.id === entries[i].id && e.updated === entries[i].updated)) return;
      initialized = !!data;
      entries = data ?? [];
      const present = kinds.filter(k => entries.some(e => e.kind === k));
      if (!present.includes(kind)) kind = '';
      const chips = el('kinds');
      chips.replaceChildren(...(present.length ? ['', ...present] : []).map(k => {
        const b = button(k || '全部位置', () => {
          kind = k;
          for (const chip of chips.children) chip.setAttribute('aria-pressed', String(chip === b));
          rows();
        });
        b.setAttribute('aria-pressed', String(k === kind));
        return b;
      }));
      const previous = filter.selectedOptions[0]?.dataset.collection;
      filter.replaceChildren(new Option('全部集合'));
      for (const c of new Set(entries.map(e => e.collection))) {
        const option = new Option(c || '未分類', c);
        option.dataset.collection = c;
        filter.add(option);
        option.selected = c === previous;
      }
      rows();
    }
  };
}
