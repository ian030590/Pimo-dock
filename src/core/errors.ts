const untouched = '這次要求未變更你的資料。';
const catalog = {
  unauthorized: [401, '這個功能需要登入。', '目前無法查看或操作資料。', '請使用通行密鑰登入。', '前往登入', '/setup'],
  food_response: [422, '無法從照片辨識出完整餐點。', '沒有儲存餐點或分數。', '請換一張餐點清楚可見的照片再試。', '重新選取照片'],
  food_nutrition: [422, '商品缺少完整營養標示。', '沒有儲存食物。', '請檢查條碼或手動輸入包裝上的營養標示。', '檢查商品'],
  grant_missing: [403, '找不到符合此次動作與目的地的有效授權。', '模組無法自動執行這項操作。', '請在連線頁檢查自動執行授權，確認範圍後重新核可。', '檢查授權', '/#connections'],
  forbidden: [403, '你目前的權限不足，無法執行這項操作。', '系統已拒絕這次要求。', '請以擁有者身分登入，或由擁有者檢查代理程式的權限。', '查看登入方式', '/setup'],
  origin: [403, '要求來自未允許的網站或網址。', '系統已拒絕這次操作。', '請從原本設定的 Pimo 網址開啟頁面後再試。', '返回登入', '/setup'],
  invalid_input: [400, '送出的資料格式不符。', '這次操作未被接受。', '請確認必填欄位與輸入格式，再重新送出。', '檢查輸入'],
  body_limit: [413, '送出的資料超過大小上限。', '系統沒有處理這份要求。', '請縮小送出的資料後再試。', '縮小資料'],
  not_found: [404, '找不到指定的項目。', '無法開啟或變更這個項目。', '請重新整理清單，確認項目仍然存在。', '重新整理'],
  action_disabled: [409, '這個動作目前無法使用。', '這次要求不會執行。', '請確認提供這個動作的模組已啟用且載入成功。', '檢查模組'],
  older_release: [409, '此版本比目前上線的版本舊，已略過', '現行版本繼續服務。', '請查看上線紀錄。', '查看上線紀錄', '/deploy'],
  action_conflict: [409, '這個動作的狀態已經改變。', '此次核可、取消或復原沒有生效。', '請重新整理並查看最新狀態，再決定下一步。', '重新整理'],
  hash_mismatch: [409, '待核可內容與你看到的版本不一致。', '系統沒有核可這個動作。', '請重新開啟待核可項目，確認完整內容後再核可。', '重新檢查'],
  idempotency_conflict: [409, '同一個重試識別碼已用於不同內容。', '原本的動作維持原樣，這次要求未被接受。', '若是新的操作，請使用新的重試識別碼。', '檢查重試識別碼'],
  step_up_required: [403, '開啟聊天需要再次確認你的身分。', '尚未建立聊天。', '請使用通行密鑰驗證，並於五分鐘內開啟聊天。', '驗證身分'],
  step_up: [403, '這項操作需要再次確認你的身分。', '系統尚未接受這次操作。', '請使用通行密鑰驗證，並於五分鐘內完成操作。', '驗證身分'],
  bank_locked: [403, '銀行紀錄已鎖定。', '目前只能查看現金與日常紀錄。', '請使用通行密鑰解鎖銀行紀錄。', '解鎖銀行紀錄'],
  last_passkey: [409, '無法刪除最後一把通行密鑰。', '你仍可使用目前的通行密鑰登入。', '請先在另一台裝置登錄通行密鑰，再刪除這一把。', '新增通行密鑰'],
  auth_failed: [401, '身分驗證失敗或已過期。', '沒有建立登入或新的通行密鑰。', '請重新開始剛才的步驟，並使用已登錄的通行密鑰或有效復原碼。', '重新驗證', '/setup'],
  setup_closed: [409, '初次設定已完成。', '無法用初次設定權杖新增通行密鑰。', '請用現有通行密鑰登入，或使用復原碼。', '開啟登入', '/setup'],
  auth_expired: [502, '外部服務的登入憑證已過期或失效。', '這次連線無法完成。', '請重新取得外部服務的憑證，更新保險箱後再試。', '重新連線'],
  permission_missing: [502, '外部服務未授予此操作所需權限。', '這次連線無法完成。', '請在外部服務確認憑證的權限，再重新操作。', '檢查權限'],
  rate_limited: [429, '操作過於頻繁，已達到使用上限。', '這次要求暫時未完成。', '請稍候再試。', '稍後重試'],
  network: [502, '無法與外部服務建立連線。', '這次動作未能確認完成。', '請先到外部服務確認操作結果，並確認網路與服務狀態後再決定是否重試。', '檢查連線'],
  timeout: [504, '外部服務未在時間內回覆。', '系統無法確認外部操作是否完成。', '請先到外部服務確認結果，再決定是否重試。', '檢查操作結果'],
  invalid_response: [502, '收到無法處理的服務回覆。', '系統無法確認外部操作是否完成。', '請先到外部服務確認結果，並檢查連接器設定。', '檢查連接器'],
  calendar_ownership: [409, '同日期的活動缺少讀經筆記識別。', '同步已暫停，本機筆記已保存。', '請移開衝突的活動，再按重試。', '重試'],
  push_host: [403, '這個推播端點不在允許的網路範圍內。', '尚未登錄此裝置，每日提醒無法送達。', '請確認推播端點使用 HTTPS 443，並核對 PM_PUSH_HOSTS 與公開 DNS 位址。', '檢查推播設定'],
  blocked_host: [403, '連接器嘗試存取不允許的網路位置。', '系統已阻擋這次連線。', '請確認連接器的網址及允許連線的網域。', '檢查連接器'],
  internal: [500, '系統處理操作時發生錯誤。', '這次操作未能確認完成。', '請先查看操作狀態。若持續發生，請提供下方的查詢編號給維護人員。', '查看操作狀態']
} as const;

export type ErrorCode = keyof typeof catalog;

export class AppError extends Error {
  code: ErrorCode;
  outcomeUncertain: boolean;

  constructor(code: ErrorCode, outcomeUncertain = false) {
    super(catalog[code][1]);
    this.code = code;
    this.outcomeUncertain = outcomeUncertain;
  }
}

export function errorCode(error: unknown): ErrorCode {
  return error instanceof AppError && Object.hasOwn(catalog, error.code) ? error.code : 'internal';
}

export function logFailure(event: string, requestId: string) {
  console.error(JSON.stringify({ event, code: 'internal', requestId }));
}

export function errorBody(code: ErrorCode, requestId: string, outcomeUncertain = false) {
  const [status, what, impact, fix, label, href] = catalog[code];
  const uncertain = ['internal', 'network', 'timeout', 'invalid_response'].includes(code);
  return {
    status,
    body: { code, what, impact: outcomeUncertain ? '動作可能已部分或全部完成。' : impact,
      data: outcomeUncertain ? '資料可能已變更，系統無法確認結果。' : uncertain ? '請確認操作狀態後再重試。' : untouched,
      fix: outcomeUncertain ? '請先確認原本的操作結果，避免重複執行。' : fix,
      action: outcomeUncertain ? { label: '查看操作狀態' } : href ? { label, href } : { label }, technical: { code, requestId } }
  };
}
