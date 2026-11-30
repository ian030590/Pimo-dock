import { randomUUID } from 'node:crypto';
import type { Runtime } from '../core/runtime.ts';
import { AppError } from '../core/errors.ts';
import { sha256 } from '../db/index.ts';
import { useModuleDb } from '../db/module-db.ts';
import { bindCashLedger } from './quick.ts';
import { makePreview } from './import.ts';
import { parseDeposits, LayoutError } from './statements.ts';
import { readStatement, StatementError } from './workbook.ts';

export const uploadPath = '/api/finance/preview';
export function statementUpload(runtime: Runtime) {
  bindCashLedger(runtime);
  if (runtime.gateway.has('finance.import')) {
    runtime.store.db.prepare('INSERT OR REPLACE INTO m_finance_instance VALUES(1,?)').run(randomUUID());
  }
  return async (request: Request) => {
    if (!runtime.gateway.has('finance.import') || !runtime.modules.enabled('finance')) throw new AppError('action_disabled');
    const limit = 5 * 1024 * 1024 + 16 * 1024;
    if (Number(request.headers.get('content-length')) > limit) throw new AppError('body_limit');
    if (!request.headers.get('content-type')?.startsWith('multipart/form-data;') || !request.body) throw new AppError('invalid_input');
    const reader = request.body.getReader(), parts: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new AppError('body_limit'); }
      parts.push(value);
    }
    const form = await new Response(new Blob(parts), { headers: { 'Content-Type': request.headers.get('content-type')! } }).formData()
      .catch(() => { throw new AppError('invalid_input'); });
    const file = form.get('file'), password = form.get('password');
    if (!(file instanceof File) || !file.size || (password !== null && (typeof password !== 'string' || password.length > 1024))) throw new AppError('invalid_input');
    if (file.size > 5 * 1024 * 1024) throw new AppError('body_limit');
    const bytes = Buffer.from(await file.arrayBuffer());
    try {
      const hash = sha256(bytes);
      const sheets = parseDeposits(readStatement(bytes, password ?? undefined));
      return useModuleDb(runtime.store.path, 'finance', true, db => makePreview(db, hash, sheets));
    } finally { bytes.fill(0); }
  };
}
export function previewProblem(error: unknown, requestId: string) {
  if (!(error instanceof LayoutError || error instanceof StatementError)) throw error;
  const code = error instanceof LayoutError ? 'statement_layout' : error.code;
  return {
    code, what: error.message, impact: '這份明細尚未匯入。', data: '現有帳目沒有變更，原檔與密碼未儲存。',
    fix: ['statement_password_required', 'statement_password'].includes(code) ? '請在開檔密碼欄輸入銀行設定的密碼，再按預覽。' :
      '請檢查原始欄位、金額與查詢期間，重新從銀行匯出後再試。', action: { label: '重新預覽' }, technical: { code, requestId }
  };
}
