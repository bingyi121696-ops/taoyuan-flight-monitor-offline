# 桃機航班 TXT 持久化採集候選方案

基準為原儲存庫 `main` 的 [6ae66041a2562511e717724a7a39cf96928546f3](https://github.com/bingyi121696-ops/taoyuan-flight-monitor/commit/6ae66041a2562511e717724a7a39cf96928546f3)；另讀取 [main README](https://github.com/bingyi121696-ops/taoyuan-flight-monitor/blob/main/README.md)。本候選固定七天、每半小時一槽。採集設定在程式內雙重關閉。只提供 Node.js 24 的合成測試。

後續部署採用[停用的雲端候選](CLOUD.md)。以下 SQLite 說明保留供既有程式與測試查閱。

## 授權與自動存取

- 桃機宣告就適用範圍內公開發布的著作權資料提供免費、非專屬利用，並要求標註來源。未查到點名這個 TXT URL 的授權、30 分鐘自動存取規則或公開再散布原始快照的明確依據。交通部另列「桃園國際機場即時航班第二版」，其資料集條件應依各自資源確認。[桃機宣告](https://web.taoyuan-airport.com/openinfo?lang=en) · [交通部資料集](https://www.motc.gov.tw/201506260001/app/govdata_list/view?id=1615&module=datagov&serno=202605200001)
- 已嘗試讀取來源主機與政策頁主機的 robots.txt，查閱工具未取得可核實內容，規則待確認。即使 robots 允許，也需分別判定頻率、私下保留和公開散布的條件。本次只查政策、文件及目錄頁。[來源主機 robots.txt](https://www.taoyuan-airport.com/robots.txt) · [政策頁主機 robots.txt](https://web.taoyuan-airport.com/robots.txt)
- 格式文件列出 20 欄逗號分隔，稱 ASCII 卻也列中文欄位。候選檢查位元組大小、控制字元、行的 20 欄及航廈、方向、航司、班次和機場欄的基本結構，原始位元組完整保存。實際字元編碼、引號規格和欄位變體尚待經允許取得的樣本確認。實際 HTTP 限 15 秒、8 MiB、指定 MIME 與未壓縮回應，無轉址與自動重試。[桃機格式文件](https://www.taoyuan-airport.com/api/imagecrop/fileid/82F74AE3-6C9F-EC11-BBB7-005056BD475F#page=1)

## 跨次持久化與復原

使用同一台主機同一份私有 SQLite。試行起點鎖定，生產工作只能開啟已初始化的資料庫。每次執行先以 SQLite 寫入交易檢查停止旗標、未完成請求、窗口與時槽唯一鍵，再提交 pending。初次寫入或提交失敗即退出。請求結束後以另一交易共同提交結果、gzip、SHA-256 去重與 403／429 停採。第二次提交失敗或程序中止時，下一次重新讀取 SQLite；已提交就沿用結果，提交未完成則由 pending 擋住後續請求。外部 HTTP 與 SQLite 無共同交易，因此犧牲有疑問時槽的覆蓋率以保留至多一次。

維護者要先關掉觸發器並確認舊工作已退出，再依證據使用程式的 recover 函式將待處理時槽封為 uncertain。掌握 403／429 證據時保存其停採碼，否則記錄 uncertain 全局停採；同一試行沒有解鎖指令。保留資料庫、伴隨檔及報表。資料庫損毀或磁碟消失時停採，禁止以空庫或較舊備份接續同一試行，避免遺失已送出的請求。只有核對當前狀態無遺漏才可續用備份。回退時先關觸發器、等程序退出，保存原庫並用停用版匯出本機報表。全數連線關閉且確認無 SQLite 附帶日誌檔時，可複製資料庫到既有私有備份位置。把備份還原到另一條路徑，核對 `PRAGMA integrity_check`、試行起點、時槽和停採狀態。回退版本只讀報表，同一試行禁止用舊程式繼續採集。

可公開欄位由 report 白名單限定為排定 UTC 時間、時槽狀態和停採類型。可先離線人工審閱。原始檔、SQLite、gzip、雜湊、實際請求時間、錯誤內文和磁碟路徑留在私有機器。若將來另做狀態發布，使用獨立工作、固定 JSON 路徑、以遠端舊 blob SHA 作條件更新。提交失敗或回應遺失時重新讀遠端、核對內容，必要時只重送狀態快照。出版流程與下載完全解耦。若改為以 Git 作採集權威狀態，須先實作遠端 CAS 的 pending 預留及提交不明時停手，且解決私有原始資料儲存，本版未實作此路線。

## 排程介面

採集器接收明確的 trial-start 和 scheduled-slot，兩者皆送完整 ISO 時間含時區，建議以台北 +08:00 設定試行起點。每槽接受原定時刻到 10 分鐘前的區間，且截止前結束請求。忘記喚醒、超時或晚到一整槽都列缺槽，禁止用工作實際啟動時間重算時槽。10 分鐘容忍是工程設定。每次新請求都要距離上一個已完成請求至少 30 分鐘。SQLite 會與結果一併保存主機開機後經過時間，並同時檢查民用時鐘和主機經過時間。考慮主機時間讀值取整，間隔另留 1 秒。開機未滿 30 分鐘又 1 秒、舊庫已有完成記錄卻缺少間隔紀錄、或間隔不足時，該次啟動回傳 `spacing_guard`。過了窗口仍無請求就列缺槽。日常請求只按原定時槽觸發，避免為了覆蓋率補抓。

未來正式 Actions 工作應獨立於 PR 測試，限受控預設分支及專用自架 runner。以同一 concurrency group 且不取消執行中工作輔助序列化，SQLite 仍是權威。PR 工作用 GitHub-hosted 並保留網路隔離。正式工作必須提供可信原定時槽，並將排定時槽固定到重跑時；GitHub schedule 可能延遲或丟失，文件的 cron 表達式本身不識別是哪次排定時刻。若無可靠時槽來源，先採本機能傳遞排定時刻的觸發方式。GitHub-hosted 在此版本會被拒絕；專用 self-hosted profile、runner 標記和工作標記都要通過，強制離線優先。[GitHub 排程](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)

## 私有儲存和驗收

| 方式 | 判定 |
| --- | --- |
| 現有本機磁碟 | 增量服務費可為零。用 repo 外的權限受限目錄、既有備份媒體及可持續開機的主機。驗證備份與還原，不把同步資料夾當活躍 SQLite。 |
| GitHub Actions 自架 runner | Actions 使用可免費，資料仍存在既有自架主機。維護、主機可用性和備份仍需自行負責。 |
| GitHub-hosted 及 artifacts/cache | Runner 磁碟跨 job 不持久；artifact 有保存期限與額度，cache 有逐出機制。Git 私有庫會寫入歷史且有容量限制，並涉及把來源資料傳給第三方。因此未確認有滿足全部要求的免費 GitHub 私有持久化。 |

[GitHub Actions 費用](https://docs.github.com/en/enterprise-cloud%40latest/billing/concepts/product-billing/github-actions) · [GitHub 配額](https://docs.github.com/en/actions/reference/limits) · [快取逐出](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching)

本機以 `node collector.mjs` 驗證停用，並以 `node --test test/collector.test.mjs` 執行合成驗收。完整合成回放使用兩個可控時鐘並逐槽加 1 秒，驗證 336 槽可有 336 次有效嘗試且無重複與未結狀態。另一個跨程序回放會故意延遲、模擬時鐘跳動及重開機，驗證間隔守衛的缺槽行為。這些測試使用合成回應。固定每半小時的現實排程可能因間隔保護產生更多缺槽。真實試行結束後要求清冊恰為 336 槽，每槽最多一次且按原定時槽歸檔。逐類公布成功、缺槽、拒絕、格式異常、未確定等數目；336 個成功是完整覆蓋。任何 403／429 或不確定結果均以停採為准，不為覆蓋率補抓。

最短啟動路徑是確認端點可依擬定頻率自動存取及本機保留後，使用現有主機、初始化一個新的私有 SQLite、以合成資料演練同一路徑和故障回退，再審閱並開啟本機試行版本。若確定的授權只涵蓋私下使用，持續只保存於本機。公開報表與正式 Actions 銜接可在試行後另行審查。
