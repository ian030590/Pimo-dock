# 已修復缺陷的性質測試

在專案根目錄執行 `PIMO_TEST_SEED=501 node --test "tests/properties/*.test.ts"` 即可重播。案例編號從 0 起算。生成器依序嘗試 shrink 提供的較小輸入，上限為 100 次。有限的頁面、角色與操作組合則直接枚舉。整合測試使用合成資料、暫存目錄、記憶體內 HTTP 請求或假傳輸層。

下表列出各測試檔（相對於 `tests/properties/`）檢查的性質。

| 性質 | 測試檔 |
|---|---|
| 玉山入帳手續費不影響金額、方向與對帳，正反列序均成立 | inputs.test.ts |
| 提款及存回現金後支出只計實際購買 | runtime.test.ts |
| 升級只改合格的未配對匯入列 | runtime.test.ts |
| 封存驗證只接受 vendor 直接子層的普通 .tgz 檔案 | inputs.test.ts |
| 擁有者重複讀取通行密鑰時，稽核筆數與鏈頭不變 | runtime.test.ts |
| 同一取消例外依操作顯示訊息，保留技術代碼 | contracts.test.ts |
| 首次 429 換模型且沿用請求，403 直接結束 | inputs.test.ts |
| tmux 清除專屬終止工作階段，保留共用名稱，重跑無副作用 | bridge.test.ts |
| 只替換核可通知，兩個核可介面都有清除動作 | contracts.test.ts |
| 候選版本依建立時間、收件順序決勝；執行時重新比較線上版本 | deployment.test.ts |
| 混合多筆取消與真正失敗時保留最近十筆失敗 | deployment.test.ts |
| 啟動工作目錄接受家目錄及子目錄，拒絕外部連結、相似前綴與缺失目錄 | bridge.test.ts |
| README 的橋接權杖命令透過 Docker Compose 呼叫容器內的 pm | contracts.test.ts |
| 純刪除沿用函式庫版本，跨版本快照失敗並保留原狀 | runtime.test.ts |
| 延後核可只可在邏輯截止時間前取消 | runtime.test.ts |
| 配對後可開啟首頁；設定部署目錄時部署頁回應 200，未設定時回應 404 | contracts.test.ts |
| 部署頁返回既存的設定區段 | contracts.test.ts |
| 發布時間顯示為台北民用時間，精確到分鐘 | inputs.test.ts |
| 有 manifest 時使用安裝版本的台北時間，缺少時沿用套件版號 | deployment.test.ts |
| 三個入口與 manifest 指向同源、尺寸相符的 PNG | contracts.test.ts |
| 過時的快速記帳新增及編輯復原保留後續編輯 | runtime.test.ts |
| 增量同步拒絕較舊的項目或集合並保留快照 | runtime.test.ts |
| 引文至少含十個正規化後的 Unicode 碼點 | inputs.test.ts |
| 指數與分數表示式保留整筆待辦文字 | inputs.test.ts |
| 越過台北午夜的寬限時間沿用原發生日與去重鍵 | runtime.test.ts |
| 另一連線已預約寫入時，閒置 tick 仍能完成 | runtime.test.ts |
| 相同種子重播原始與縮小後的失敗案例 | inputs.test.ts |

## 環境檢查

CI 以 Docker Compose 執行 `scripts/smoke.sh`。手機留白與控制項尺寸另見 `tests/spacing-ui-check.ts`。合成傳輸層測試的範圍不含真機推播、供應商限流或線上 Zotero 服務。
