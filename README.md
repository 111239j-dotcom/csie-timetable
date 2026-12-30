# 虎科大課表

手機課表網頁，加上每天早上 6 點的 LINE 或 ntfy 通知。用 GitHub Pages、GitHub Actions 和 Cloudflare Workers 執行，不需要主機。

## 設定

1. 把這個資料夾放進公開的 GitHub 專案 `csie-timetable`，分支名稱用 `main`。
2. **Settings → Pages**：Source 選 `Deploy from a branch`，分支選 `main`、資料夾選 `/ (root)`。
   網址是 `https://你的帳號.github.io/csie-timetable/`。
3. **Settings → Secrets and variables → Actions**：新增 `NTFY_TOPIC`，填一個別人猜不到的頻道名稱（英文、數字、`-`、`_`）。
4. iPhone 安裝 ntfy，訂閱同一個頻道名稱。
5. **Actions → 每日課表通知 → Run workflow**：手機會立刻收到測試通知。
6. 用 Safari 打開網址，按「分享 → 加入主畫面」。

## 使用

- **小考和功課**：在「考試功課」頁填好後新增，新增後 LINE 會馬上傳一則確認，前一天和當天早上會提醒。還沒設定鑰匙時，會改到 GitHub 送出。只有專案主人開的 issue 才算。關閉 issue 就會移除。
- **指定時間提醒**：在 LINE 跟 AI 說「明天通識課前10分鐘提醒我做線上測驗」，存在 Worker 的 Durable Object，用它的 alarm 準時傳 LINE（push，每次 1 則額度）。
- **停課、補課、換教室**：在 LINE 跟 AI 說「下週三國文停課」，存成 issue，課表網頁和通知會跟著改。欄位是 `科目：`、`備註：`，加上 `停課：日期`（整天停課的科目是「全部課程」），或 `補課：日期`、`時間：10:10-12:00`、`教室：`，或 `換教室：日期`、`直到：日期`、`教室：`（每週同一天，直到那天為止）。
- **修改課表**：在「後台」照步驟貼一次 GitHub 鑰匙（fine-grained token，只選這個專案，Contents 和 Issues 設為 Read and write），之後就能直接用表單修改。鑰匙只存在該瀏覽器的 localStorage，絕對不要寫進檔案。
- **直接編輯 `data.json`**：`day` 是星期（1–7），`start`、`end` 是節次。
- **登出所有裝置**：把 `index.html` 的 `LOGIN_VERSION` 加 1。遺失裝置時，還要到 GitHub 刪除鑰匙。
- **後台密碼**：在 `index.html` 的 `ADMIN_PASSWORD`。網頁程式碼是公開的，它只能避免隨手點進去；修改資料的權限由 GitHub 鑰匙控管。

## 通知

- 每天台北時間 06:00 由 Cloudflare Worker（`worker/`）傳到 LINE，06:05 再檢查一次。GitHub Actions 是備用，06:10 以後發現還沒傳才補傳，同一天只會傳一則。
- 沒有設定 Worker 時，刪掉 `notify.yml` 的 `WORKER_URL`，只靠 GitHub Actions 也能傳，但常會晚好幾個小時。
- 傳到 LINE：建立 LINE 官方帳號、開啟 Messaging API，把 channel access token 存成 `LINE_TOKEN`，再把官方帳號加為好友。設定後就不會再傳到 ntfy。官方帳號的所有好友都會收到通知。
- 每天都會通知，內容有當天的課、考試、功課和學校行事曆（進行中的，加上下一個）。`events` 沒有接下來的日程時，沒課的日子就不通知；有小考、功課、大考週，或大考倒數 14、7、3、1 天時仍會通知。
- 專案 60 天沒有新的提交，GitHub 會停掉備用通知和新增後的確認。快到期時通知會提醒，在後台按「延長備用通知」就能延長。
- 如果常出現 429 錯誤（ntfy 限制流量），可以註冊免費的 ntfy 帳號，把 access token 存成 `NTFY_TOKEN`。

## 資料來源

- [虎科大 115 學年度行事曆](https://www.nfu.edu.tw/zh_tw/nfu_calendar)
- 節次時間：虎科大教務查詢整合平台 2023 年的課表文件
