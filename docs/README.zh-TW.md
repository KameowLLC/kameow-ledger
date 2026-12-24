# kameow-ledger（繁體中文）

> 本文件是 [README.md](../README.md) 的中文摘要，內容以英文版為準。

給外國人持有的一人美國 LLC 用的記帳系統。交易從 [Mercury](https://mercury.com)（和選用的 Stripe）同步進來，系統建議分類，
你確認，按月關帳，年底交得出 **Form 5472** 和損益數字。跑在你自己的 Cloudflare 帳號上。

這個系統只為**一間公司、一個使用者**設計，每一頁都可以切換**九種語言**：繁體中文、簡體中文、英文、日文、韓文、西班牙文、葡萄牙文（巴西）、法文、德文。它幫你記帳、把數字交給會計師，不是稅務或會計建議。

## 特色

- 交易自動進來：Mercury 的銀行帳戶、信用卡、Treasury，以及 Stripe（總額和手續費分開記）；每天同步、隨時手動同步，或用 webhook 幾秒內進來
- AI 只提出建議：先看固定對應和你設的規則，剩下的由 Claude 或 OpenAI 建議，你確認才算數
- 已關帳的月份不會變：資料庫的 trigger 會擋，更正用合計為 0 的調整
- 對帳：每個帳戶都和銀行回報的餘額一致才能關帳
- 報表：任何期間的損益和股東往來（Form 5472），可以匯出 CSV
- AI 指令：用你的語言問帳，工具只能讀；附發票可以產生提案，由你確認
- 提醒事項：Form 5472、懷俄明州年報、續約，和從交易算出來的訂閱清單
- 收據和每日備份存在 R2；選用的狀態信、提醒信、關帳封存信和每週備份信

## 快速開始

在本機試用需要 Node 22，不用任何帳號或 API key，資料庫一開始是空的：

```sh
npm install
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev                      # http://localhost:8787
```

`.dev.vars` 會關掉登入，只在 localhost 有效。

每一頁和每個設定的說明見 [Usage](usage.md)。

## 部署

需要 Cloudflare 帳號（Workers 付費方案）和自己的網域、Mercury 唯讀 token、Anthropic（或 OpenAI）API key。

你的設定放在你自己的**私有 repo**，再把 kameow-ledger 以 git submodule 放進去：

```
ledger-private/
├── app/               # kameow-ledger，你正在用的版本
├── wrangler.jsonc     # 你的網址和 ID
└── deploy.sh          # ./deploy.sh staging | production
```

- 你的網址和 ID 不會公開，也不用改程式碼。`wrangler.jsonc` 只寫和 `app/wrangler.jsonc` 不同的值，部署時自動合併。
- API key 不放在任何一個 repo，由 `deploy.sh` 存進 Worker，之後每次部署都會保留。
- 程式碼只有一份，不會各改各的。更新就是把 `app/` 移到新的版本，每次移動都是一個 commit。

第一次設定，先在 GitHub 建立一個空的私有 repo，再到自己的電腦上執行：

```sh
git init -b main ledger-private
cd ledger-private
git submodule add https://github.com/KameowLLC/kameow-ledger app
cp -r app/deploy/template/. .
```

接著：

1. 建立 D1 資料庫和 R2 bucket，把網址和 ID 填進 `wrangler.jsonc`。
2. 把 `secrets.example` 複製成 `.secrets.production`，填入 API key（git 會忽略這個檔案）。
3. commit 並推到你的私有 repo。
4. 執行 `./deploy.sh production`，完成後刪掉 `.secrets.production`。

之後的更新：

- `follow.yml` 每小時檢查一次，有通過檢查的新版本就把 `app/` 移過去。讓 Cloudflare 接上你的私有 repo，staging 就會自動部署。
- 在 staging 看過沒問題，再執行 `git pull` 和 `./deploy.sh production`。正式環境只部署 GitHub 上 `main` 的內容，而且會先問你。

每一步的指令、登入、staging、webhook 和寄信的設定見 [Deployment](deployment.md)。

## 安全性

- 每一頁都要有效的 Cloudflare Access 憑證，由 Worker 自己驗證；`ACCESS_TEAM_DOMAIN` 和 `ACCESS_AUD` 沒填時全部回 403。
- GET 和 HEAD 以外的請求都要帶網站自己的 `Origin`。
- webhook 檢查寄送方的簽章（300 秒內），同一個事件只處理一次。
- AI 不能寫入帳本，只能讀，或留下等你確認的提案；帳號不會送給 AI，送出的欄位列在 [Usage](usage.md#what-is-sent-to-the-ai)。
- 每週備份信的附件是整個資料庫，不想要的話在設定頁關掉。

回報漏洞請見 [SECURITY.md](../.github/SECURITY.md)，不要開公開的 issue。

## 回報問題與貢獻

本專案不接受 pull request。所有修改都由維護者搭配 AI coding agent 完成，規則寫在
[AGENTS.md](../AGENTS.md)。請改為開 issue，詳見 [CONTRIBUTING.md](../.github/CONTRIBUTING.md)。

## 授權

MIT，見 [LICENSE](../LICENSE)。
