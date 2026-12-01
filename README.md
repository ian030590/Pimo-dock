<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg">
  <img src="docs/logo-light.svg" alt="Pimo" width="320">
</picture>

# Pimo-dock

Pimo 是供一人使用的自架工作台，可記帳、記錄飲食、管理待辦事項、整理研究資料。瀏覽器使用通行密鑰登入。Docker Compose 會建立資料與主金鑰兩個獨立的磁碟區。

## 目錄

- [操作影片](#操作影片)
- [快速開始](#快速開始)
- [安裝指南](#安裝指南)
  - [系統需求](#系統需求)
  - [安裝 Docker](#安裝-docker)
  - [下載專案](#下載專案)
  - [設定（選填）](#設定選填)
  - [啟動與確認](#啟動與確認)
  - [建立通行密鑰](#建立通行密鑰)
  - [從其他裝置連線](#從其他裝置連線)
  - [更新](#更新)
  - [停止與移除](#停止與移除)
  - [疑難排解](#疑難排解)
- [設定](#設定)
- [備份與還原](#備份與還原)
- [模組與外部服務](#模組與外部服務)
  - [代理主機](#代理主機)
  - [讀經資料](#讀經資料)
- [開發模組](#開發模組)
- [授權條款](#授權條款)

## 操作影片

[![使用通行密鑰登入 Pimo，記錄花費與飲食，操作日曆、待辦與筆記](docs/demo.gif)](docs/demo.mp4)

影片依序示範使用通行密鑰登入、記錄花費與飲食、新增並復原待辦、新增日曆行程、新增並完成專案任務，以及儲存和搜尋筆記。

點擊動態圖可開啟 MP4；影片使用示範資料。

## 快速開始

```sh
git clone https://github.com/ian030590/Pimo-dock
cd Pimo-dock
docker compose up -d --build --wait
docker compose exec pimo pm auth setup-token
```

在同一部電腦開啟 [Pimo 設定頁](http://localhost:3000/setup)，貼上設定碼，依瀏覽器提示建立通行密鑰。

## 安裝指南

### 系統需求

準備 Git、Docker Engine 或 Docker Desktop，以及支援通行密鑰的瀏覽器。Docker Compose 須使用支援 `up --wait` 和巢狀環境變數展開的 v2 版本。專案的 CI 只在 Ubuntu 24.04 x86-64 上測試，ARM 尚未測試。同一份資料只能由一個 Pimo 伺服器開啟。

### 安裝 Docker

- macOS 或 Windows：安裝 Docker Desktop，然後開啟應用程式。[macOS 安裝說明](https://docs.docker.com/desktop/setup/install/mac-install/) · [Windows 安裝說明](https://docs.docker.com/desktop/setup/install/windows-install/)
- Linux：依發行版安裝 Docker Engine 和 Compose 外掛。[Docker Engine 安裝說明](https://docs.docker.com/engine/install/) · [Compose 外掛安裝說明](https://docs.docker.com/compose/install/linux/)

開啟終端機，執行下列指令。第一個指令應列出用戶端與伺服器版本，第二個會顯示 Compose 版本。

```sh
docker version
docker compose version
```

### 下載專案

```sh
git clone https://github.com/ian030590/Pimo-dock
cd Pimo-dock
```

後續的 Docker Compose 指令都在這個資料夾執行。

### 設定（選填）

預設可直接啟動。若要換連接埠，請在專案資料夾複製一份 `.env.example`，將副本命名為 `.env`，寫入下列設定：

```dotenv
PM_PUBLISH_PORT=8080
```

這樣本機網址就會變成 `http://localhost:8080`。以下步驟以預設連接埠 3000 為例。其他選項見[設定](#設定)。

### 啟動與確認

```sh
docker compose up -d --build --wait
docker compose ps
```

確認 `pimo` 的狀態顯示 `healthy`。在同一部電腦用瀏覽器開啟 [健康檢查頁](http://localhost:3000/healthz)，應會看到 `{"ok":true}`。

### 建立通行密鑰

請先決定日後登入的網址。若要用手機或其他電腦登入，先完成[從其他裝置連線](#從其他裝置連線)的設定，再從正式網址建立通行密鑰。

```sh
docker compose exec pimo pm auth setup-token
```

在登入網址後加上 `/setup`，例如 `http://localhost:3000/setup`。貼上終端機顯示的設定碼，在 15 分鐘內依瀏覽器提示完成註冊。將畫面上的復原碼離線保存，以便遺失通行密鑰時使用。

### 從其他裝置連線

預設只在主機的 `127.0.0.1` 開放連接埠。從其他裝置使用時，請透過 HTTPS 反向代理連線。也可以透過 VPN 存取這個代理。通行密鑰在 localhost 以外需要 HTTPS 與瀏覽器信任的憑證。

以同一部主機上的 Caddy 為例，先讓裝置能從網域名稱連到 Caddy。將下列範例的 `pimo.example.com` 換成自己的網域，寫入 Caddyfile 並套用設定：

```caddyfile
pimo.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

在 Pimo 的 `.env` 設定相同的網站來源，執行 `docker compose up -d --wait` 套用：

```dotenv
PM_ORIGIN=https://pimo.example.com
```

`PM_ORIGIN` 要與瀏覽器的網址來源一致，包含非預設連接埠。代理須保留瀏覽器送來的 `Host`，Pimo 會比對它與 `PM_ORIGIN` 的主機名稱和連接埠。若修改過 `PM_PUBLISH_PORT`，也要修改 Caddyfile 中的轉送連接埠。

### 更新

先建立並驗證備份，再下載新版並重建容器。原有磁碟區會保留。

```sh
docker compose exec pimo pm backup create
docker compose exec pimo pm backup verify
git pull --ff-only
docker compose up -d --build --wait
```

### 停止與移除

執行 `docker compose down` 可停止服務並移除容器，保留資料與主金鑰磁碟區。要繼續使用時，執行 `docker compose up -d --wait`。

**使用預設設定時，`docker compose down -v` 會永久刪除資料與主金鑰兩個磁碟區。** 只有在確定要清除資料時才加上 `-v`。若要保留還原能力，請先將已驗證的備份與主金鑰分別存放到磁碟區以外。

### 疑難排解

|狀況|處理方式|
|---|---|
|啟動時顯示連接埠已被占用|在 `.env` 將 `PM_PUBLISH_PORT` 改為可用的連接埠，再執行 `docker compose up -d --wait`，用新網址連線。|
|使用反向代理時，Pimo 拒絕網站來源|核對瀏覽器網址的協定、網域和連接埠與 `PM_ORIGIN` 是否一致，並確認代理保留原始 `Host`。|
|初次設定碼已過期|若尚未完成註冊，重新執行 `docker compose exec pimo pm auth setup-token`，舊碼會失效，請使用新碼。|
|容器顯示 `unhealthy`|執行 `docker compose logs pimo` 查看啟動訊息，依訊息檢查設定與檔案權限。|

## 設定

選填欄位留白會使用預設值。修改 `.env` 後，執行 `docker compose up -d` 套用。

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

## 開發模組

在 modules 建立小寫識別名稱的目錄，以 module.json 宣告名稱、版本、群組與動作。index.ts 匯出 actions，各動作提供輸入驗證、風險等級、說明與執行函式。可復原的動作須提供 undo。資料表以 m_模組名_ 為前綴，依序在 migrations 放入 SQL。可參考 modules/notes。外部 API 連接器可用 connector.json 宣告允許的主機與操作。

使用 Node 26.13.1 執行 `npm ci --ignore-scripts`、`npm run typecheck` 與 `npm test`。完整測試需 openssl、restic 與本機 socket 權限。

## 授權條款

本專案採用 [MIT 授權](LICENSE)。`vendor/` 與 `public/vendor/` 內的第三方套件依各自的授權條款。
