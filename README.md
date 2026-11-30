# Pimo-dock

Pimo 是供一人使用的自架工作台，可記帳、記錄飲食、管理待辦事項、整理研究資料。瀏覽器使用通行密鑰登入。Docker Compose 會建立資料與主金鑰兩個獨立的磁碟區。

## 第一次啟動

先安裝 Docker 與 Docker Compose。預設設定可以直接使用。

```sh
git clone https://github.com/ian030590/Pimo-dock
cd Pimo-dock
docker compose up -d --build --wait
docker compose exec pimo pm auth setup-token
```

在同一部電腦開啟 http://localhost:3000/setup，貼上設定碼，建立通行密鑰，並將復原碼離線保存。設定碼有效期為 15 分鐘。服務只支援單一執行個體，同一份資料只能由一個 Pimo 伺服器開啟。

## 網址與設定

預設只在主機的 127.0.0.1 開放連接埠。從其他裝置使用時，可在主機上設定 HTTPS 反向代理，或透過 VPN 連到提供 HTTPS 的代理。通行密鑰在 localhost 以外需要 HTTPS 與瀏覽器信任的憑證。將 PM_ORIGIN 設成瀏覽器實際使用的來源，包含非預設連接埠。反向代理須保留原始 Host，Pimo 會與 PM_ORIGIN 比對。

可複製 `.env.example` 為 `.env`，修改後執行 `docker compose up -d`。選填欄位留白會使用預設值。

|設定|用途與預設值|
|---|---|
|PM_PUBLISH_PORT|主機連接埠，預設 3000。|
|PM_ORIGIN|預設為 http://localhost 加上主機連接埠。|
|PM_RP_ID|通行密鑰的網域，預設取自 PM_ORIGIN。變更後既有通行密鑰將無法用於新網域。|
|PM_EXERCISE_ORIGIN|相容的運動紀錄服務 HTTPS 來源，例如 https://exercise.example.com，只填來源。|
|PM_BIBLE_DATA_DIR|容器內的經文資料目錄，預設 /bible。直接以 Node 執行時預設為模組目錄下的 bible/data。|
|PM_BIBLE_CALENDAR_ID|選用的 Google 日曆 ID，需搭配保險箱內的 bible-google 服務帳戶憑證，並授予該帳戶日曆寫入權限。|
|PM_PUSH_HOSTS|允許的推播主機，以逗號分隔，預設包含 Apple、Google 與 Mozilla 的推播端點。|
|PM_APPROVAL_DELAY_MS|核准高風險動作後的等待時間，預設 8000 毫秒。|
|PM_MODULES_DIR|模組目錄，預設為工作目錄下的 modules。只載入自己信任的程式。|
|PM_DEPLOY_DIR|舊版交付控制主機介面。Docker 安裝請留白。|
|RESTIC_REPOSITORY、RESTIC_PASSWORD_FILE|選用的加密備份儲存庫與密碼檔，兩者須一起設定。|

映像使用 UID/GID 1000，在 0.0.0.0:3000 接收容器內的連線。資料位於 /data，主金鑰位於 /keys/master.key。SQLite 資料庫 /data/pimo.sqlite 保存模組紀錄、帳號、保險箱與稽核紀錄。保險箱內的憑證以主金鑰衍生的金鑰加密。一般模組資料仍需靠主機與備份的存取權限保護。

## 備份與還原

```sh
docker compose exec pimo pm backup create
docker compose exec pimo pm backup verify
```

預設備份位於 /data/backups，包含一致的 SQLite 快照與驗證清單。請將快照複製到另一個儲存裝置。主金鑰要另外保存，遺失後無法驗證與還原備份。以下指令的目的地請換成自己的備份位置。

```sh
docker compose cp pimo:/data/backups /path/to/backup-disk/
(umask 077 && docker compose exec -T pimo cat /keys/master.key > /path/to/separate-key-storage/master.key)
```

還原需要原來的主金鑰。在新主機上，請在第一次啟動服務前，用下列指令將保存的金鑰寫入空的 keys 磁碟區。

```sh
docker compose run --rm -T pimo sh -c 'set -C; umask 077; cat > /keys/master.key' < /path/to/separate-key-storage/master.key
```

以下範例從外接磁碟上的單一快照目錄還原到新的資料磁碟區。快照與掛載目錄需讓 UID 1000 可讀取。先停止服務，保留舊磁碟區。

```sh
docker compose stop pimo
docker volume create pimo-restored
docker compose run --rm -T -v pimo-restored:/data -v /path/to/snapshot:/snapshot:ro pimo pm backup restore --to /data --from /snapshot
```

成功後在 compose.override.yaml 指定還原的磁碟區，執行 `docker compose up -d --wait` 並登入確認。

```yaml
volumes:
  data:
    external: true
    name: pimo-restored
```

要改用 restic，可將下列設定合併到 compose.override.yaml。先在主機準備儲存庫目錄與密碼檔，讓 UID 1000 能寫入目錄、讀取密碼。密碼請另外保存。

```yaml
services:
  pimo:
    environment:
      RESTIC_REPOSITORY: /repository
      RESTIC_PASSWORD_FILE: /run/secrets/restic-password
    volumes:
      - /path/to/repository:/repository
      - /path/to/password-file:/run/secrets/restic-password:ro
```

新儲存庫先執行一次 `docker compose run --rm pimo restic init`。套用設定後，相同的備份與驗證指令會使用 restic。還原最新快照時，執行 `docker compose run --rm -v pimo-restored:/data pimo pm backup restore --to /data`，目標磁碟區須為空。

## 升級

先建立並驗證備份，再執行 `git pull --ff-only` 與 `docker compose up -d --build --wait`。磁碟區會保留。移除容器時使用 `docker compose down`，加上 `-v` 會刪除 Compose 管理的資料與主金鑰磁碟區。

## 模組與外部服務

|模組|需要的資料或服務|
|---|---|
|快速輸入、待辦、財務、筆記、日曆、團隊、檔案、音樂、影片|基本紀錄使用本機資料庫。檔案模組記錄路徑與連結，外部檔案及影音需自行保存。|
|飲食|手動記錄可離線使用。查條碼會連到 Open Food Facts，辨識照片需設定 Google AI 金鑰，核准後會送出照片。|
|運動|需提供相容的運動紀錄 API，在設定頁輸入服務權杖。服務須支援動作庫、每日規劃、月曆、打卡上傳與照片讀取。|
|文獻|使用 Zotero API 同步書目。附件可依設定從 Zotero 或 pCloud WebDAV 讀取。|
|研究|研究紀錄存在本機。文獻索引使用文獻模組，委派分析需連線的 agentd 主機。|
|代理|在自己的代理主機上執行 Claude Code 或 Codex，需要 agentd 與 tmux。|
|讀經|需自行提供經文。每日裝置提醒使用瀏覽器推播服務，筆記可選擇同步到 Google 日曆。|

### 代理主機

在 Pimo 主機執行 `docker compose exec pimo pm agent create agent-host --actions agents.bridge`，妥善保存顯示的權杖。在 macOS 代理主機準備同一份專案、Node 26、tmux、已登入的 claude 與 codex，執行 `bash agentd/install-macos.sh`，依提示輸入網站來源與權杖。安裝程式會建立使用者層級 LaunchAgent。設定與權杖位於 ~/.config/pimo-agentd，執行狀態與日誌位於 ~/.local/state/pimo-agentd。工作會使用該主機登入帳號的權限。

### 讀經資料

專案與映像未附經文。請自行確認來源授權。轉檔工具接受和合本的 66 卷、1189 章、31103 節。每章一個 JSON 檔，檔名如 Gen.1.json，書卷代碼與章數見 modules/bible/canon.ts。以下只示範一列資料格式。

```json
{"book":"Gen","chapter":1,"name":"創世記","short":"創","verses":[[1,"測試文字"]]}
```

```sh
node tools/pack-cuv.ts /path/to/chapters /path/to/packed-bible
```

將輸出的整個目錄以唯讀方式掛載。資料缺漏時讀經模組會停用，其他模組仍可使用。

```yaml
services:
  pimo:
    volumes:
      - /path/to/packed-bible:/bible:ro
```

### 開發模組

在 modules 建立小寫識別名稱的目錄，以 module.json 宣告名稱、版本、群組與動作。index.ts 匯出 actions，各動作提供輸入驗證、風險等級、說明與執行函式。可復原的動作須提供 undo。資料表以 m_模組名_ 為前綴，依序在 migrations 放入 SQL。可參考 modules/notes。外部 API 連接器可用 connector.json 宣告允許的主機與操作。

使用 Node 26.13.1 執行 `npm ci --ignore-scripts`、`npm run typecheck` 與 `npm test`。完整測試需 openssl、restic 與本機 socket 權限。
