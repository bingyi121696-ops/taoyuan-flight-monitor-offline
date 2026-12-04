# 正式 TXT 採集部署

## 私有學術研究的來源決策（2026-12-04）

研究者接受現有時鐘條件與來源使用的不確定性，決定以非營利、私有學術用途啟用七天試行。適用來源為桃園國際機場官方[航班資訊純文字版](https://www.taoyuan-airport.com/flightopendata)所列的客機 v4 TXT，資料出處為桃園國際機場股份有限公司。依該頁引用條件，保留原始內容及來源署名，gzip 快照只存私有 D1。未取得桃機個別書面授權，亦未取得桃機對本試行的背書或派工許可。已查閱來源頁及[網站安全政策](https://www.taoyuan-airport.com/cts)，未發現明確禁止本次自動採集的條文。網站的 robots.txt 請求轉向首頁，沒有可讀規則可作額外依據。遇明確禁止或存取拒絕，停止採集。政府開放資料平臺目前列的是不同的 CSV 端點。

私有 D1 workflow 與 runner 使用 `FLIGHT_MONITOR_RESEARCH_SOURCE_DECISION=1` 記錄本次研究者決策，`PRIVATE_D1_APPROVED=1` 記錄研究者同意私有儲存。這兩個開關代表研究者決策。私有路徑的啟用指示以本節為準，`FLIGHT_MONITOR_SOURCE_APPROVED` 保留給原有公開路徑且維持未設定，公開 Git job 保持停用。工作流程另維持時鐘、Free、正式起點和時槽檢查。

兩個正式 job 固定為 false。Cloudflare Worker 的派工與採集介面預設關閉，cron 清單為空，沒有 D1 綁定。啟用後由 Cloudflare 傳遞原定時槽，GitHub Actions 在標準 `ubuntu-24.04` runner 上執行 Node.js 24。LG GRAM 可關機。既有 repo 是公開的，標準 GitHub-hosted runner 免費。兩種路徑均不產生 Actions artifacts 或快取。保留 repo 目前的公開設定。[GitHub Actions 計費](https://docs.github.com/en/billing/concepts/product-billing/github-actions)

## 來源與儲存

目前尚未確認指定 TXT 的授權。請[桃機公司](https://web.taoyuanairport.com.tw/phone)轉航班資料或網站營運窗口，附上 `https://www.taoyuan-airport.com/uploads/flightx/a_flight_v4.txt`，書面確認七天每 30 分鐘自動存取、私有雲 gzip 留存期限，以及是否允許附來源公開再散布完整快照。[桃機資料開放宣告](https://web.taoyuan-airport.com/openinfo?lang=en)

- **公開 Git** 僅在桃機書面允許公開再散布且符合其署名條件後使用。原始 gzip 存在本 repo 的 `cloud-production-state` 分支，各原定時槽一個檔案；Git 歷史也會留存。每個 gzip 上限 1,000,000 bytes，336 槽最多 336 MB，加上 Git 中繼資料。提交以既有 Git 的比對並更新方式寫入，pending 先提交，原始 gzip 與完成狀態同一次提交。
- **私有 D1 Free** 僅在桃機允許私有雲留存且帳戶免費額度足夠時使用。GitHub 只執行下載與壓縮，gzip 直接經 HTTPS 上傳到需要專用密鑰的 Cloudflare Worker。只有 D1 綁定與有權限的 Cloudflare 帳戶管理者可讀取快照。Worker 只回傳採集帳本，沒有取回快照的 HTTP 路由。停用預覽 URL，限制 Cloudflare 帳戶成員及 GitHub secret 的使用者。gzip 不寫入外部 repo、Actions 日誌、artifact 或快取。

## D1 Free 的容量與停止條件

D1 Free 文件列出每庫 500 MB、每帳戶共 5 GB／10 個資料庫、每日 500 萬讀列／10 萬寫列。Workers Free 另有每日 100,000 次 HTTP 請求、5 個 cron 及每次 10 ms CPU；本試行一天 48 次派工，通常每槽 5 次 Worker HTTP 呼叫，D1 寫入最多 3 列／槽，約 144 列／日（另計初始化和帳戶其他用途）。Free 達用量上限時查詢會失敗。上線前須確認帳戶採 Free、仍有 cron 與資料庫名額，並以最大尺寸合成 gzip 驗證 Worker CPU、輸送、D1 寫入和實際用量。這些條件尚無帳戶可核對。[D1 限制](https://developers.cloudflare.com/d1/platform/limits/) · [D1 計費](https://developers.cloudflare.com/d1/platform/pricing/) · [Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)

D1 的 BLOB、字串及資料列各限 2,000,000 bytes，SQL 語句限 100,000 bytes，每句最多 100 個綁定參數。gzip 傳送二進位正文，以 ArrayBuffer View 綁定 BLOB，最多 500,000 bytes／份；SQL 固定，單句最多 10 個參數。pending 和完成各自使用條件版本更新。完成時，D1 `batch()` 把版本更新、容量檢查和 gzip 插入放進同一交易；CAS 失敗時插入條件亦不成立。若 D1 拒絕提交，既有 pending 會阻止下一次採集。資料庫應專用，保持單一寫入途徑，避免回復舊版或以新資料庫繼續同一試行。[D1 型別綁定](https://developers.cloudflare.com/d1/worker-api/) · [D1 交易](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)

336 × 500,000 = 168,000,000 bytes gzip 上限。完整試行先預留約 200 MB 作為容量估算，其中 32 MB 留給 SQLite 頁面、帳本及其他開銷；以上線前的實測與帳戶可用容量核定。每次先確認仍可容納一份最大 gzip；剩餘預算不足會在碰到 TXT 前寫入停採。若實際 gzip 超過單份上限，該次留下容量停採紀錄，不保存截斷檔。TXT 本身仍有 8 MiB 下載上限。D1 Free 的七天 Time Travel 是復原窗口。若桃機要求的刪除期限也涵蓋可復原副本，須確認 D1 能符合；超出可用容量、CPU 或保留條件時，私有路徑維持停用。[D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)

## 原定時槽與實際間距

Worker 使用 Cloudflare 的 `scheduledTime`，每半小時一槽，在原定時刻後 10 分鐘內派工。試行從指定整點或半點起算，共 336 槽。重跑沿用原定時槽；過期、過早、被 GitHub 取代或未滿間距的槽略過，不補抓。每槽至多一次來源請求，最多 336 槽，成功份數可以較少。

runner 用同一個 Cloudflare Worker 的 HTTPS 時間端點取得 UTC 樣本，採兩秒單向時鐘誤差預算，另完整計入網路往返時間，並和 runner 牆鐘核對。只用本程序的單調時鐘短期推算；跨 runner 保存的是請求完成的 UTC 上界。下一次只有在其 UTC 下界比前次完成上界至少晚 30 分鐘，而且整個誤差區間仍在本槽窗口內時才發出請求。往返超過兩秒、樣本超過 30 秒、牆鐘不符、完成前後樣本不相容、或無法確認狀態寫入時，都會跳槽或留下 pending 停採。緊鄰的 30 分鐘槽可能因前一請求仍在執行及時鐘保留量而缺槽。

上述保護依賴 Cloudflare UTC 時鐘維持在配置的誤差內，官方的 `scheduledTime` 文件未承諾跨執行環境的時鐘偏差上限。開啟前以獨立可信 UTC 來源核對時鐘與往返預算，且只有可接受該誤差假設時才設 `FLIGHT_MONITOR_CLOCK_APPROVED=1`。403、429 或未確認的 pending 一律停採。遇停採先關派工，檢查權威狀態；禁止清空或回退後重跑同一試行。[Cloudflare 排程時間](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/)

## 授權及額度確認後開啟

1. 選一種已獲准的儲存方式及同一個 ISO 8601 試行起點（含時區，對齊整點或半點）。公開 Git 由有權限的 repo 擁有者在本 repo 執行 `PUBLIC_GIT_APPROVED=1 node cloud-collection.mjs init-public '<起點>' public-git`，只建立空帳本，若正式狀態分支已存在會拒絕覆寫。私有 D1 先建立專用 Free 資料庫，套用 `production-d1.sql`，用 `node cloud-collection.mjs initial-state '<起點>' d1 168000000` 產生 JSON，再在 D1 初始化 `INSERT INTO authority (id, revision, state, bytes) VALUES (1, '<新 UUID>', '<該 JSON>', 0);`。若核定較低預算，初始化、Worker 和 GitHub 都用相同額度。
2. 設 GitHub 變數 `FLIGHT_MONITOR_TRIAL_START`、`FLIGHT_MONITOR_SOURCE_APPROVED=1`、`FLIGHT_MONITOR_CLOCK_APPROVED=1`、`PRODUCTION_WORKER_URL`（HTTPS 根網址）。公開模式另設 `FLIGHT_MONITOR_STORAGE_MODE=public-git` 和 `PUBLIC_GIT_APPROVED=1`；D1 模式另設 `FLIGHT_MONITOR_STORAGE_MODE=d1`、`PRIVATE_D1_APPROVED=1`、`D1_FREE_CONFIRMED=1` 和 `D1_TRIAL_BYTES`。只替換選中 job 的 `if: ${{ false }}`。公開 Git 條件使用 `github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && vars.FLIGHT_MONITOR_SOURCE_APPROVED == '1' && vars.FLIGHT_MONITOR_CLOCK_APPROVED == '1' && vars.FLIGHT_MONITOR_STORAGE_MODE == 'public-git' && vars.PUBLIC_GIT_APPROVED == '1' && github.event.repository.private == false`。私有 D1 條件使用 `github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && vars.FLIGHT_MONITOR_SOURCE_APPROVED == '1' && vars.FLIGHT_MONITOR_CLOCK_APPROVED == '1' && vars.FLIGHT_MONITOR_STORAGE_MODE == 'd1' && vars.PRIVATE_D1_APPROVED == '1' && vars.D1_FREE_CONFIRMED == '1'`。
3. 為 Worker 配置 HTTPS 路由。可使用免費的 workers.dev，啟用時仍關閉預覽 URL。設定 Worker 的 `IO_TOKEN` 與 GitHub 的 `PRODUCTION_IO_TOKEN` 為同一專用隨機密鑰。D1 模式還須在 Worker 配置綁定名 `DB`、`STORAGE_MODE=d1` 和 `D1_TRIAL_BYTES`。驗證私有存取及時間後，設定 `IO_ENABLED=1`、`DISPATCH_ENABLED=1`、相同的 `TRIAL_START` 和 `crons = ["*/30 * * * *"]`。派工憑證用限制於本 repo 的細粒度短效憑證，授予 Actions: write 與必要的 Metadata: read，設定為 Worker 的 `DISPATCH_TOKEN`。預留至少 15 分鐘讓 cron 傳播。試行結束或停採後關閉 cron 和派工，撤銷憑證，按來源核准期限處理資料。[Cron 配置](https://developers.cloudflare.com/workers/configuration/cron-triggers/) · [GitHub 派工權限](https://docs.github.com/en/rest/actions/workflows?apiVersion=2026-03-10#create-a-workflow-dispatch-event)
