# 停用的雲端候選

正式 TXT 採集的停用接線及啟動條件見 [正式部署](PRODUCTION.md)。以下描述既有的合成方案。

外部排程事件的 scheduledTime 直接轉為帶時區的原定時槽，與試行起點一起送入 GitHub workflow_dispatch。GitHub-hosted runner 的派工只接受預設分支的時槽輸入。同一 concurrency group 不取消執行中的工作。GitHub 可能替換等候中的工作，因此應接受缺槽。工作重跑沿用原輸入。試行每半小時一槽，共 336 槽。過早、逾窗或與前次完成間距不足時略過。

目前 Worker 硬停用，未有部署設定。GitHub 手動派工只執行合成測試，並在無網路的程序中用臨時 Git 權威及兩個獨立副本檢查時槽與寫入。寫入共用狀態的 job 硬停用。即使將來開啟共用合成 job，也只能生成內建合成資料，且只能寫入 cloud-synthetic-state。採集器仍以原來的停用路徑執行。

## 跨次狀態

共用分支須事先初始化為指定試行，缺分支或無法驗證讀回時退出。每個狀態提交以讀得的 SHA 為唯一父提交，推送時以同一 SHA 作條件，並讀回遠端確認。先確認 pending 才能產生一次合成結果。結果、gzip 快照和 403／429 停採同一提交保存。結果寫入失敗且遠端仍為 pending 時，其他 runner 也停採。提交回覆不明時本次退出，不重送。下一次只依重新讀得的權威狀態判斷。討論恢復前應保留原分支，禁止強推回捲、刪除或以舊備份補寫。保護分支並限制唯一寫入者，是改用真實採集前的部署條件。

## 儲存與啟動

公開 Git 內嵌 gzip 僅適合合成資料及少量經授權公開的資料。Git 歷史會保留資料，分支 tip 的大小不等於歷史大小。正式試行前須以授權樣本估算容量，正式公開模式宜將 gzip 個別存為以雜湊定址的檔案，與狀態一起提交，避免每次重寫累積快照。

若只獲准私有保留，可評估 Cloudflare D1 Free，以同庫交易儲存預留、結果和分塊 gzip。單庫 500 MB，帳戶共 5 GB，單列／BLOB 2 MB，每天讀 500 萬列、寫 10 萬列，超出日額度時查詢失敗。此選項需要另實作 D1 交易及量測真實資料體積，不能直接把目前的 Git fixture 改指向 D1。公共 GitHub 候選使用標準 runner 免費。若將候選庫改為私有，以 GitHub Free 帳戶每月 US$12 內含運算額度及 500 MB artifacts 為估算基礎，運算額度與帳戶其他計入的運算用量共享。

1. 取得指定 TXT 的 30 分鐘自動存取及雲端留存許可。若要公開原始快照，再取得公開再散布許可。
2. 選定正式狀態後端與單一寫入者。以合成資料在 GitHub-hosted runner 做單次派工、跨兩次工作讀回與故障測試，驗證部署權限及設定的原定時槽。雲端主機的時鐘偏差上限及間距保護也須驗證，不能把本機 uptime 用於不同 runner。
3. 在另行授權後部署外部 cron 與最小權限的派工憑證，初始化新試行並審閱正式請求接線後啟用。無須本機常駐或做七天離線驗收。

- [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
- [Cloudflare D1 限制](https://developers.cloudflare.com/d1/platform/limits/)
- [Cloudflare D1 免費配額](https://developers.cloudflare.com/d1/platform/pricing/)
- [GitHub Actions 計費](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
