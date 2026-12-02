export function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

export function button(label, click, primary = false) {
  const b = node('button',label,primary ? 'button primary' : 'button');
  b.type = 'button';
  b.onclick = click;
  return b;
}

export function editorField(editor, name, title, type, value, max, required = false) {
  const l = node('label', title), input = node(type === 'textarea' ? type : 'input');
  if (type !== 'textarea') input.type = type;
  input.name = name;
  input.value = value ?? '';
  input.required = required;
  if (max) input.maxLength = max;
  l.append(input);
  editor.append(l);
  return input;
}

export function showUndoFeedback(feedback, undo, message, id) {
  feedback.hidden = false;
  feedback.firstElementChild.textContent = message;
  undo.hidden = !id;
  if (id) undo.focus();
}

export async function request(path, body, signal) {
  const response = await fetch(path, body === undefined ? { signal } : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}));
    throw Object.assign(new Error(), problem, { httpStatus: response.status });
  }
  return response.json();
}

export function passkeyProblem(error) {
  if (error?.name === 'NotAllowedError' || error?.name === 'AbortError') {
    return { what: '通行密鑰驗證已取消或逾時。', impact: '這次驗證沒有完成。', data: '這次驗證未變更你的資料。',
      fix: '準備好裝置後，請再試一次。', technical: { code: error.name } };
  }
  return error;
}

export function browserProblem(error) {
  if (!(error instanceof DOMException) || 'what' in error) return error;
  return { what: '瀏覽器中止了這次操作。', impact: '這次操作沒有完成。', data: '你的資料未變更。',
    fix: '請重新整理頁面後再試一次；若持續發生，請複製技術細節給維護人員。', technical: { code: error.name } };
}

export function showProblem(box, error, stale = '') {
  if (!box.firstElementChild) {
    const fields = node('dl', undefined, 'problem-fields');
    for (const [key, label] of Object.entries({ what: '發生什麼事', impact: '影響', data: '你的資料', fix: '怎麼解決' })) {
      const value = node('dd');
      value.dataset.field = key;
      fields.append(node('dt', label), value);
    }
    const action = node('a', undefined, 'button');
    const details = node('details', undefined, 'technical');
    const technical = node('pre');
    const copy = node('button', '複製技術細節', 'button');
    copy.type = 'button';
    const message = node('span', undefined, 'meta');
    message.setAttribute('role', 'status');
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(technical.textContent); message.textContent = '已複製'; }
      catch { message.textContent = '請選取上方技術細節後複製。'; }
    };
    details.append(node('summary', '技術細節'), technical, copy, message);
    const updated = node('p', undefined, 'stale');
    box.append(updated, fields, action, details);
  }
  const fallback = { what: '無法取得伺服器回覆。', impact: '畫面無法確認最新狀態。', data: '如果剛送出操作，請先確認執行結果。',
    fix: '請確認裝置可連到伺服器，再重新整理。' };
  for (const item of box.querySelectorAll('[data-field]')) item.textContent = error?.[item.dataset.field] || fallback[item.dataset.field];
  const action = box.querySelector('a');
  const href = error?.action?.href;
  action.hidden = true;
  if (href) {
    try {
      const url = new URL(href, location.origin);
      if (url.origin === location.origin && url.protocol === location.protocol) {
        action.href = url.href;
        action.textContent = error.action.label;
        action.hidden = false;
      }
    } catch { /* 無法使用的修復連結不顯示。 */ }
  }
  const updated = box.querySelector('.stale');
  updated.hidden = !stale;
  updated.textContent = stale;
  box.querySelector('pre').textContent = '錯誤代碼：' + (error?.technical?.code || 'network') +
    '\n查詢編號：' + (error?.technical?.requestId || '未取得');
  box.querySelector('[role="status"]').textContent = '';
  if (box.hidden) box.querySelector('details').open = false;
  box.hidden = false;
}
