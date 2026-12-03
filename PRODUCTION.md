# 正式 TXT 採集部署

本候選送交審閱時，GitHub job 的條件固定為 false，Worker 的派工開關是 0，cron 清單為空。正式試行沿用既有 SQLite 採集器，狀態與 gzip 存在同一個私有資料庫，透過交易保留 pending、完成結果及 403／429 停採旗標。

## 來源與儲存

桃機的[網站資料開放宣告](https://web.taoyuan-airport.com/openinfo?lang=en)允許在其範圍內附來源重製與公開傳輸。官方[格式文件](https://www.taoyuan-airport.com/api/imagecrop/fileid/82F74AE3-6C9F-EC11-BBB7-005056BD475F#page=1)有格式資訊。兩份資料都未明示指定 TXT 的 30 分鐘自動存取、第三方私有雲留存或公開原始檔。來源主機 robots.txt 未能核實。可請[桃機公司](https://web.taoyuanairport.com.tw/phone)轉航班資料或網站營運窗口，一次以書面詢問完整 TXT URL、七天每半小時一次、私有雲 gzip 留存期限，以及是否允許另行公開原始快照。

選用已有且經核准的私有 Linux 雲端主機與持久磁碟時，SQLite、標準自架 Actions 與每天 48 次 Workers Free 派工可在既有容量與方案內免增量服務費。主機可用性、容量與方案仍須證實。工作主機需專用且僅執行信任的工作，使用 Node.js 24，資料庫放於工作區之外、同一台主機的私有持久磁碟，以專用帳號持有，目錄權限 0700、資料庫權限 0600。按每次最多 8 MiB 預留至少 3 GiB 給七天原始快照，另留資料庫、交易檔與私有備份空間。主機遺失、資料庫損壞或有 pending 時先停派工，依 README 的復原流程處理。同一試行不能重建空庫、倒退資料庫或切換成另一台主機採集。原始檔和帳本不經 GitHub 或 Cloudflare。

## 確認後開啟

1. 源站與儲存批准後，確認候選 repo 為私有，限制可用的工作與寫入者，再連接標籤為 `flight-monitor-private` 的專用自架 runner。使用 runner 帳號及 `umask 077`，執行 `node collector.mjs init /absolute/private/trial.sqlite <trial-start>`。選有時區且落在整點或半點的起點。將路徑及起點分別填入 GitHub 變數 `FLIGHT_MONITOR_DB_PATH`、`FLIGHT_MONITOR_TRIAL_START`，並將 `FLIGHT_MONITOR_SOURCE_APPROVED` 與 `FLIGHT_MONITOR_STORAGE_APPROVED` 設為 `1`。
2. 審閱後將正式 job 的 `if` 改為 `${{ github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && github.event.repository.private == true && vars.FLIGHT_MONITOR_SOURCE_APPROVED == '1' && vars.FLIGHT_MONITOR_STORAGE_APPROVED == '1' }}`。工作用 `GITHUB_TOKEN` 只授予 `contents: read`。外部派工使用限這個 repo、短效且僅含 **Actions: write** 與 GitHub 必要的 **Metadata: read** 的細粒度憑證，放在 Worker 的 `DISPATCH_TOKEN`。
3. 把相同起點填入 Worker 的 `TRIAL_START`，把 `DISPATCH_ENABLED` 設為 `1`，在 `wrangler.production.toml` 加入 `crons = ["*/30 * * * *"]`，使用該配置部署。預留至少 15 分鐘讓設定傳播。試行後將開關設回 0、移除 cron 並撤銷派工憑證。遇停採亦先關派工。

## 原定時槽與實際時間

Cloudflare 的 cron 以 UTC 為準，`scheduledTime` 提供原定時刻的 Unix 毫秒值。台北時區 UTC+8 的整點、半點與 UTC 整點、半點對齊。Worker 用原定時刻派工，重跑時沿用同一組輸入。傳播期間、晚到或被 GitHub 取代的派工可能缺槽。採集器用同一台主機的牆鐘及 uptime 檢查與前次請求完結的間距，兩個時鐘都必須符合限制。開機後先滿 30 分鐘加 1 秒，舊狀態不完整時停手。主機應使用持續校時，確認系統時間與 uptime 可用。派工與採集都限制在原定時刻後不到 10 分鐘，最後一槽仍採相同窗口，七天後無可接受的時槽。若相鄰派工的實際間隔不足，略過且不補抓。每槽最多嘗試一次，336 是時槽上限，實際成功筆數可低於 336。

[Cloudflare 時間語義](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/) · [Cron 傳播](https://developers.cloudflare.com/workers/configuration/cron-triggers/) · [Workers 費用](https://developers.cloudflare.com/workers/platform/pricing/) · [GitHub 派工權限](https://docs.github.com/en/rest/actions/workflows?apiVersion=2026-03-10#create-a-workflow-dispatch-event) · [自架 runner 使用限制](https://docs.github.com/en/actions/reference/security/secure-use)
