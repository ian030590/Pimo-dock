const signin = document.getElementById('signin');
const delivery = document.getElementById('delivery');
const version = document.getElementById('version');
const status = document.getElementById('status');
const waiting = document.getElementById('waiting');
const results = document.getElementById('results');
let busy = false;

const labels = {
  received: '已收到', approved: '已核可', activating: '正在上線', live: '已上線',
  rolled_back: '已回復原版本', failed: '上線失敗',
  cancelled: '已取消', rejected: '已拒絕', expired: '已過期', needs_attention: '需要查看'
};

async function request(path, body) {
  const response = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  if (response.status === 401) {
    signin.hidden = false;
    delivery.hidden = true;
    version.textContent = '';
  }
  const json = await response.json();
  if (!response.ok) throw new Error(json.fix ?? '請稍候再試。');
  return json;
}

function item(text) {
  const element = document.createElement('li');
  element.textContent = text;
  return element;
}

async function clearApprovals() {
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    const previous = await registration?.getNotifications?.({tag:'approvals'});
    for (const notification of previous ?? []) notification.close();
  } catch {}
}

async function command(row, cancel) {
  if (busy) return;
  busy = true;
  for (const button of waiting.querySelectorAll('button')) button.disabled = true;
  try {
    const base = '/api/approvals/' + encodeURIComponent(row.actionId);
    if (cancel) {
      await request(base + '/cancel', {});
      status.textContent = '已取消排程。';
    } else {
      if (!window.PublicKeyCredential?.parseRequestOptionsFromJSON) throw new Error('請換到支援通行密鑰的瀏覽器。');
      const { options, challengeId } = await request('/api/auth/step-up/options', {});
      const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
      const credential = await navigator.credentials.get({ publicKey });
      await request('/api/auth/step-up/verify', { challengeId, response: credential.toJSON() });
      await request(base + '/approve', { payloadHash: row.payloadHash });
      status.textContent = '已核可，正在等候上線。';
    }
    void clearApprovals();
  } catch (error) {
    status.textContent = error.name === 'Error' ? error.message : '未完成通行密鑰驗證，請重試。';
  } finally {
    busy = false;
    for (const button of waiting.querySelectorAll('button')) button.disabled = false;
    await refresh();
  }
}

async function refresh() {
  if (busy) return;
  try {
    const [system, rows] = await Promise.all([request('/api/system/status'), request('/api/deployments')]);
    if (busy) return;
    signin.hidden = true;
    delivery.hidden = false;
    version.textContent = '目前版本 ' + system.version + '（' + (system.releaseSha?.slice(0, 12) ?? '首次安裝') + '）';
    const candidates = rows.filter(row => row.actionState === 'pending' || row.actionState === 'scheduled');
    waiting.replaceChildren(...candidates.map(row => {
      const entry = item(row.version + '（' + row.sha.slice(0, 12) + '）提交附註：' + (row.title || '無'));
      const hash = document.createElement('p');
      hash.textContent = '核可摘要值 ' + row.payloadHash;
      const button = document.createElement('button');
      const cancel = row.actionState === 'scheduled';
      button.type = 'button';
      if (!cancel) button.classList.add('primary');
      button.textContent = cancel ? '取消上線' : '核可上線';
      button.addEventListener('click', () => command(row, cancel));
      entry.append(hash, button);
      return entry;
    }));
    if (!candidates.length) waiting.append(item('目前沒有待處理的候選版本。'));
    const recent = rows.filter(row => !candidates.includes(row)).slice(0, 10);
    results.replaceChildren(...recent.map(row => {
      const label = labels[row.actionState] ?? labels[row.state] ?? '需要查看';
      return item(row.sha.slice(0, 12) + ' ' + label + (row.reason ? '。' + row.reason : ''));
    }));
    if (!recent.length) results.append(item('目前沒有上線紀錄。'));
  } catch {
    if (signin.hidden) status.textContent = '暫時無法讀取上線狀態，稍後會重試。';
  }
}

void refresh();
setInterval(() => { if (!waiting.contains(document.activeElement)) void refresh(); }, 3000);
