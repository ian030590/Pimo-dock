import { node } from './problem.js';

export function setup({ $, api, command, action, undoAction }) {
  const editor = $('notes-editor'), list = $('notes-list'), search = $('notes-search');
  const title = $('notes-title'), body = $('notes-body'), tags = $('notes-tags'), pinned = $('notes-pinned');
  let notes = [], selected, undoId;
  function rows() {
    const q = search.value.trim().toLowerCase();
    const visible = notes.filter(n => [n.title, n.body, ...n.tags].some(s => s.toLowerCase().includes(q)));
    const focused = list.contains(document.activeElement) && document.activeElement.dataset.id;
    list.replaceChildren(...visible.map(note => {
      const button = node('button', note.title);
      button.dataset.id = note.id;
      const details = [...(note.pinned ? ['已置頂'] : []), ...note.tags];
      if (details.length) button.append(node('small', details.join(' · ')));
      button.onclick = () => open(note);
      const li = node('li');
      li.append(button);
      return li;
    }));
    if (focused) list.querySelector('[data-id="' + focused + '"]')?.focus({ preventScroll: true });
    $('notes-empty').textContent = visible.length ? '' : q ? '找不到符合的筆記。' : '目前沒有筆記。';
  }
  function canDiscard() {
    const changed = title.value !== (selected?.title ?? '') || body.value !== (selected?.body ?? '').replace(/\r\n?/g, '\n') ||
      tags.value !== (selected?.tags.join('，') ?? '') || pinned.checked !== !!selected?.pinned;
    return editor.hidden || !changed || confirm('放棄目前編輯的內容？');
  }
  function open(note) {
    if (!canDiscard()) return;
    selected = note;
    title.value = note?.title ?? '';
    body.value = note?.body ?? '';
    tags.value = note?.tags.join('，') ?? '';
    pinned.checked = !!note?.pinned;
    $('notes-delete').hidden = !note;
    editor.hidden = false;
    title.focus();
  }
  function close() {
    selected = undefined;
    editor.hidden = true;
    editor.reset();
    $('notes-new').focus();
  }
  function feedback(message, id) {
    undoId = id;
    $('notes-feedback').hidden = false;
    $('notes-feedback').firstElementChild.textContent = message;
    $('notes-undo').hidden = !id;
    if (id) $('notes-undo').focus();
  }
  $('notes-new').onclick = () => open();
  $('notes-cancel').onclick = () => { if (canDiscard()) close(); };
  search.oninput = rows;
  function save(remove) {
    const target = selected ? { id: selected.id, updated: selected.updated } : {};
    const input = remove ? target : { ...target, title: title.value, body: body.value,
      tags: tags.value.split(/[,，]/).map(tag => tag.trim()).filter(Boolean), pinned: pinned.checked };
    command(async () => {
      editor.inert = $('notes-library').inert = true;
      try {
        const receipt = await action('notes.' + (remove ? 'delete' : selected ? 'edit' : 'create'), input);
        close();
        feedback(remove ? '已刪除筆記。' : '已儲存筆記。', receipt.id);
      } finally { editor.inert = $('notes-library').inert = false; }
    });
  }
  editor.onsubmit = event => { event.preventDefault(); save(false); };
  $('notes-delete').onclick = () => save(true);
  $('notes-undo').onclick = () => command(async () => {
    await undoAction(undoId);
    feedback('已復原。');
    $('notes-new').focus();
  });
  $('notes-export').onclick = () => command(async () => {
    const { markdown } = await api('/api/read/notes.export');
    const link = node('a');
    link.href = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
    link.download = '筆記.md';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  });
  return {
    read: () => api('/api/read/notes.list'),
    render(data) {
      $('notes-state').hidden = !!data;
      $('notes-state').textContent = data ? '' : '筆記模組已停用。';
      $('notes-work').hidden = !data;
      notes = data ?? [];
      rows();
    }
  };
}
