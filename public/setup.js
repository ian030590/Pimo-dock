import { browserProblem, passkeyProblem, request, showProblem } from './problem.js';

const status = document.getElementById('status');
const enroll = document.getElementById('enroll');
const login = document.getElementById('login');
const recover = document.getElementById('recover');
const tokenField = document.getElementById('token');
let recovering = false;

function openDeviceLink() {
  const match = /^#device=([\w-]{43})$/.exec(location.hash);
  if (!match) return;
  recovering = false;
  tokenField.value = match[1];
  enroll.closest('details').open = true;
  history.replaceState(null, '', location.pathname + location.search);
  document.querySelector('h1').textContent = '加入手機';
  login.hidden = recover.closest('details').hidden = true;
  tokenField.hidden = enroll.querySelector('label[for="token"]').hidden = true;
  const create = enroll.querySelector('[type="submit"]');
  create.textContent = '建立通行密鑰';
  create.focus();
}
openDeviceLink();
window.addEventListener('hashchange', openDeviceLink);
tokenField.addEventListener('input', () => { recovering = false; });

const problem = document.getElementById('problem');
const post = (path, body = {}) => request('/api/auth/' + path, body);

function onSubmit(form, run) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = new FormData(form);
    const buttons = document.querySelectorAll('button');
    buttons.forEach(button => { button.disabled = true; });
    status.textContent = '';
    problem.hidden = true;
    try {
      if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON ||
          !window.PublicKeyCredential?.parseRequestOptionsFromJSON) {
        status.textContent = '這個瀏覽器無法使用通行密鑰。請確認使用原本設定的網址，並使用最新版瀏覽器重試。';
        return;
      }
      await run(fields);
      form.reset();
    } catch (error) {
      showProblem(problem, browserProblem(error));
      status.textContent = '操作未完成。';
    } finally {
      buttons.forEach(button => { button.disabled = false; });
    }
  });
}

async function register(token) {
  const { challengeId, options } = await post('setup/options', { token });
  const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options);
  const response = (await navigator.credentials.create({ publicKey }).catch(error => { throw passkeyProblem(error); })).toJSON();
  const result = await post('setup/verify', { token, challengeId, response });
  status.textContent = '通行密鑰已登錄，且已登入。';
  document.getElementById('codes').replaceChildren(...result.recoveryCodes.map(code => {
    const entry = document.createElement('li');
    entry.textContent = code;
    return entry;
  }));
  document.getElementById('recovery-codes').hidden = result.recoveryCodes.length === 0;
  document.getElementById('continue').hidden = result.recoveryCodes.length > 0;
  return result.recoveryCodes.length;
}

onSubmit(enroll, async fields => {
  const codes = await register(fields.get('token').trim());
  if (!codes && !recovering) location.assign('/');
});
onSubmit(recover, async fields => {
  const code = fields.get('code').trim();
  tokenField.value = (await post('recovery', { code })).token;
  recovering = true;
  enroll.closest('details').open = true;
  document.getElementById('token').focus();
  status.textContent = '復原碼已驗證。請按「登錄」新增通行密鑰。';
});
onSubmit(login, async () => {
  const { challengeId, flowToken, options } = await post('login/options');
  const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
  const response = (await navigator.credentials.get({ publicKey }).catch(error => { throw passkeyProblem(error); })).toJSON();
  await post('login/verify', { challengeId, flowToken, response });
  status.textContent = '已登入 Pimo。';
  location.assign('/');
});
