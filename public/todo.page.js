import { node } from './problem.js';

export function setup({ $, api, command, action, undoAction }) {
  const dialog = $('todo-dialog'), editor = $('todo-editor'), quick = $('todo-title');
  let selected, projects = [], detail, today, undoId, signature, baseline;
  const readOne = (name, id) => api('/api/read/todo.' + name + '?id=' + encodeURIComponent(id));
  const button = (label, click) => {
    const b = node('button', label, 'button');
    b.type = 'button';
    b.onclick = click;
    return b;
  };
  function feedback(label, id) {
    undoId = id;
    $('todo-feedback').hidden = false;
    $('todo-feedback').firstElementChild.textContent = label;
    $('todo-undo').hidden = !id;
    if (id) $('todo-undo').focus();
  }
  function write(name, input, label, after) {
    command(async () => {
      $('todo-work').inert = true;
      editor.inert = true;
      try {
        const receipt = await action('todo.' + name, input);
        after?.(receipt);
        if (dialog.open) dialog.close();
        undoId = receipt.id;
      } finally { $('todo-work').inert = editor.inert = false; }
      feedback(label, undoId);
    });
  }
  const values = () => Object.fromEntries(new FormData(editor));
  const discard = () => baseline === JSON.stringify(values()) || confirm('放棄目前編輯的內容？');
  dialog.oncancel = event => { if (!discard()) event.preventDefault(); };
  function field(label, key, tag, value, type) {
    const wrap = node('label', label), input = node(tag);
    input.name = key;
    if (type) input.type = type;
    input.value = value ?? '';
    wrap.append(input);
    $('todo-fields').append(wrap);
    return input;
  }
  function open(task, project) {
    const item = task ?? project, isTask = !!task;
    const target = item && { id: item.id, updated: item.updated };
    $('todo-heading').textContent = isTask ? '管理任務' : project ? '管理專案' : '新增專案';
    $('todo-fields').replaceChildren();
    editor.querySelector('.problem').hidden = true;
    const title = field(isTask ? '任務名稱' : '專案名稱', isTask ? 'title' : 'name', 'input', task?.title ?? project?.name);
    title.required = true;
    title.maxLength = 160;
    if (isTask) field('到期日', 'due', 'input', task.due, 'date');
    field('備註', 'note', 'textarea', item?.note).maxLength = 24000;
    const controls = $('todo-controls'), save = node('button', '儲存', 'button primary');
    controls.replaceChildren(save, button('取消', () => { if (discard()) dialog.close(); }));
    editor.onsubmit = event => {
      event.preventDefault();
      const input = values();
      if (isTask && !discardOther(['title', 'note', 'due'])) return;
      if (isTask) write('task.edit', { ...target, title: input.title, note: input.note, due: input.due || null }, '已儲存任務。');
      else write(project ? 'project.edit' : 'project.create', { ...target, name: input.name, note: input.note }, '已儲存專案。',
        receipt => { if (!project) selected = receipt.result.id; });
    };
    if (task) {
      const select = field('移至專案', 'project', 'select');
      for (const p of projects) select.add(new Option(p.name + (p.archived ? '（已封存）' : ''), p.id));
      select.value = task.project;
      const position = field('同到期日順序', 'position', 'input', task.position, 'number');
      position.min = 0;
      position.max = 2147483647;
      const move = button('移動任務', () => {
        if (select.value !== task.project && discardOther(['project'])) write('task.move', { ...target, project: select.value }, '已移動任務。');
      });
      move.disabled = true;
      select.onchange = () => { move.disabled = select.value === task.project; };
      const reorder = button('更新順序', () => {
        if (position.reportValidity() && position.value && discardOther(['position']))
          write('task.reorder', { ...target, position: position.valueAsNumber }, '已更新順序。');
      });
      reorder.disabled = true;
      position.oninput = () => { reorder.disabled = !position.value || position.valueAsNumber === task.position; };
      controls.append(move, reorder);
    }
    function discardOther(keys) {
      const original = JSON.parse(baseline);
      return Object.entries(values()).every(([k,v]) => keys.includes(k) || original[k] === v) || confirm('放棄其他欄位的變更？');
    }
    if (project) controls.append(button(project.archived ? '取消封存' : '封存專案', () => {
      if (discard()) write('project.archive', { ...target, archived: !project.archived }, project.archived ? '已取消封存。' : '已封存專案。');
    }));
    if (item) {
      const del = button(isTask ? '刪除任務' : '刪除專案', () => {
        if (discard()) write(isTask ? 'task.delete' : 'project.delete', target, isTask ? '已刪除任務。' : '已刪除專案。');
      });
      if (project && detail.tasks.length) {
        del.disabled = true;
        controls.append(node('p', '請先移出或刪除專案內的所有任務。'));
      }
      controls.append(del);
    }
    baseline = JSON.stringify(values());
    dialog.showModal();
    title.focus();
  }
  function selectProject(id) {
    if (id === selected || (quick.value && !confirm('放棄尚未新增的任務？'))) return;
    command(async () => {
      const data = id ? await readOne('detail', id) : null;
      selected = id;
      quick.value = '';
      $('todo-done').open = false;
      draw(data);
      (id ? $('todo-name') : $('todo-new')).focus();
    });
  }
  function draw(data) {
    detail = data;
    const list = $('todo-project-list');
    list.replaceChildren(...projects.map(p => {
      const li = node('li'), b = button(p.name, () => selectProject(p.id));
      b.setAttribute('aria-current', String(p.id === selected));
      b.append(node('small', [p.archived && '已封存', '未完成 ' + p.open, p.overdue && '逾期 ' + p.overdue].filter(Boolean).join(' · ')));
      li.append(b);
      return li;
    }));
    if (!projects.length) list.append(node('li', '目前沒有專案。'));
    $('todo-projects').parentElement.classList.toggle('selected', !!data);
    $('todo-content').hidden = !data;
    $('todo-name').textContent = data?.project.name ?? '請選擇專案';
    $('todo-note').textContent = data?.project.note ?? '';
    if (!data) return;
    const closed = $('todo-done'), done = closed.querySelector('ul'), pending = $('todo-open');
    done.replaceChildren(); pending.replaceChildren();
    for (const task of data.tasks) {
      const complete = task.done_at !== null;
      const li = node('li'), edit = button(task.title, () => open(task));
      const toggle = button(complete ? '標為未完成' : '完成', () =>
        write('task.toggle', { id: task.id, updated: task.updated }, complete ? '已標為未完成。' : '已完成任務。'));
      toggle.setAttribute('aria-label', toggle.textContent + '：' + task.title);
      li.append(edit, toggle);
      if (task.due) li.append(node('small', (!complete && task.due < today ? '逾期' :
        !complete && task.due === today ? '今天到期' : '到期日') + ' ' + task.due));
      (complete ? done : pending).append(li);
    }
    closed.querySelector('summary').textContent = '已完成 (' + done.children.length + ')';
    $('todo-open-empty').hidden = !!pending.children.length;
  }

  $('todo-new').onclick = () => {
    if (!quick.value || confirm('放棄尚未新增的任務？')) { quick.value = ''; open(); }
  };
  $('todo-edit').onclick = () => open(null, detail.project);
  $('todo-back').onclick = () => selectProject(undefined);
  $('todo-quick').onsubmit = event => {
    event.preventDefault();
    write('task.create', { title: quick.value, project: selected }, '已新增任務。', () => { quick.value = ''; });
  };
  $('todo-undo').onclick = () => command(async () => { await undoAction(undoId); feedback('已復原。'); $('todo-new').focus(); });
  $('todo-export').onclick = () => command(async () => {
    const { markdown } = await readOne('export', selected);
    const link = node('a');
    link.href = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
    link.download = detail.project.name + '.md';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  });
  return {
    async read() {
      const overview = await api('/api/read/todo.overview');
      const id = overview.projects.some(p => p.id === selected) ? selected : undefined;
      return { ...overview, detail: id ? await readOne('detail', id) : null };
    },
    render(data) {
      $('todo-work').hidden = !data;
      $('todo-state').hidden = !!data;
      $('todo-state').textContent = data ? '' : '專案待辦模組已停用。';
      if (!data && dialog.open) dialog.close();
      const updated = JSON.stringify(data);
      if (signature === updated) return;
      signature = updated;
      projects = data?.projects ?? [];
      today = data?.today;
      selected = data?.detail?.project.id;
      draw(data?.detail);
    }
  };
}
