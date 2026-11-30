import assert from 'node:assert/strict';
import { test } from 'node:test';
const { browserProblem, passkeyProblem }: {
  browserProblem: (error: unknown) => unknown;
  passkeyProblem: (error: DOMException) => { what: string; technical: { code: string } };
} = await import(new URL('../public/problem.js', import.meta.url).href);

test('browser and passkey cancellations retain their context and technical code', () => {
  for (const name of ['AbortError', 'NotAllowedError']) {
    const error = new DOMException('', name);
    assert.deepEqual(browserProblem(error), {
      what: '瀏覽器中止了這次操作。', impact: '這次操作沒有完成。', data: '你的資料未變更。',
      fix: '請重新整理頁面後再試一次；若持續發生，請複製技術細節給維護人員。', technical: { code: name }
    });
    const passkey = passkeyProblem(error);
    assert.equal(passkey.what, '通行密鑰驗證已取消或逾時。');
    assert.equal(passkey.technical.code, name);
  }
  const server = Object.assign(new Error(), { what: '伺服器錯誤。' });
  assert.equal(browserProblem(server), server);
  const network = new TypeError('Failed to fetch');
  assert.equal(browserProblem(network), network);
});

test('the browser handler preserves a formatted passkey problem', () => {
  const problem = passkeyProblem(new DOMException('', 'NotAllowedError'));
  assert.equal(browserProblem(problem), problem);
});
