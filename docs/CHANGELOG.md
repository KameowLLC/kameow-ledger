# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- First public version.
- Every page can be read in nine languages: Traditional Chinese, Simplified
  Chinese, English, Japanese, Korean, Spanish, Portuguese (Brazil), French and
  German. The switch is at the bottom of the sidebar (on a phone, the globe at the
  top right). The mails, and what an AI answers, are in the language chosen.

### Changed

- 股東往來 counts a 交易 corrected with a 調整 once, in the year it happened, under
  the category it has now. The page says how many were corrected; the CSV has a
  new last column, `corrected_from`.
- 紀錄 says in words what became of each webhook event; one that a closed month
  kept out no longer reads as written.
- An account whose 交易 are not all read yet says so on 總覽 and 對帳, and keeps
  every month from closing, even when what was read adds up to the balance.
- The AI assistant knows that a 規則 it proposes can be set on a Stripe 商品, a
  direction and an amount.
- `D1_DATABASE_ID` and `SITE_URL` are no longer settings: the daily backup
  exports the database in `database_id`, and mails link to the hostname in
  `routes`. A settings file that still has them works while they agree;
  otherwise the deployment stops and says which to check.
- Mail needs only `STATUS_EMAIL_FROM` in the settings; the `send_email` binding
  follows from it.
- Staging backs up when it has the secret `CF_API_TOKEN`. If another backup
  setting is then missing, the backup fails with a 警示, as in production.
- A form that is refused names every field it cannot read, in the page's words,
  not only the first. What only the books can tell (a 代碼 already taken, a closed
  month) may be refused after that.
- A 會計科目 whose 排序 is left empty is listed after the ones the system comes
  with, not first.
- Every form says in place why it was refused, and keeps what was filled in. Only
  the dialogs did; the others led to an empty page with the reason. A 關帳 that is
  refused gives its reasons under its button.
- An export of more than 20,000 交易 is refused, with what to do instead. It
  stopped at 20,000 without saying so. The files of a 關帳 hold all their 交易,
  however many.
- A month can be closed once a sync has read the balances after it ended. It
  could be closed on an older balance, with the 交易 of its last days missing.
- An account closed at Mercury, or taken out of `STRIPE_ACCOUNTS`, is marked 已停用,
  and a 警示 says what balance it was left at. It kept every month from closing. One
  closed at Mercury is read once more first, so its last 交易 are in the books, and
  one still 處理中 by then is recorded when Mercury posts it.
- While an account's balance does not agree with the bank's, each sync reads all
  its 交易 again, so one that was missed comes in by itself.
- Saving a 規則 leaves a 交易 alone that already waits in 待確認 under that same 分類
  by that same 規則: it waits for you, because its amount changed, say.
- `BUSINESS_TZ` is no longer a setting: nothing read it. Days are Wyoming's.
- A card confirmed with 「這個對象以後都這樣分」 takes the payee's other cards along:
  those the new 規則 confirms go too, and one that still waits shows its new 分類.
  Confirming a 提案 also updates the other open ones of its conversation that it
  changes.
- The 描述 of a Stripe payment for several products has a comma between them, not
  「、」. A 規則 that compares the whole of such a 描述 has to be changed to match.
- On a phone, the reminders on 總覽 are cards, as on 提醒事項.
- 每日狀態信 is called 狀態信: only one of its three choices sends it every day.
- The pages call you 你. 分類來源 on a 交易's page and the account of a 股東代墊 said
  負責人, and 紀錄 called your names in 設定 those of the 股東, which is now only a
  word of accounting, as in 股東代墊.

### Fixed

- A 調整 no longer counts as money in and money out: in the cash flow on 總覽, in
  the totals of the 交易 list (which now show 調整 apart), and in 沒有收據.
- Form 5472 figures: a loan corrected to a contribution or a distribution was
  counted as three dealings.
- A 調整 to 待分類 is refused: it waited where no page listed it, and its month
  could not be closed. The forms that confirm no longer offer 待分類.
- A 改分類 提案 says when it cannot be confirmed (its 會計科目 was turned off, the
  交易 is there already), and one to 待分類 is not made.
- A 規則 or a GL code 對照 to 待分類 is refused: it took 交易 out of the AI's queue
  without filing them. One from before is turned off by this update.
- A 規則 whose 會計科目 was turned off cannot be turned on: it filed nothing. The
  交易 such a 規則 had kept on 待分類 go to the AI.
- 請 AI 重新分類 is not offered for a Stripe payment with sales tax, which is never
  sent to the AI.
- A page or a 提案 card left open no longer decides on what it never showed. When
  the 交易 has another day, amount, payee, 分類 or 備註 by then, or the 規則, the
  會計科目, the 設定 or the 警示 is not as it was shown, nothing is written and the
  form says what changed. 確認全部有把握的 skips such a card. The worst of them: a
  card confirmed with 「這個對象以後都這樣分」 after the bank changed the payee made a
  規則 for a payee it had not shown.
- 停用 on the 規則 page turns the 規則 off, whatever happened to it since the page
  was opened. It turned one already off back on.
- 紀錄, the refusals and the 警示 of a closed month say 續約, 等於 or 已作廢 where
  they showed the stored code.
- A text with line breaks is no longer refused as too long: each break counted as
  two characters.
- A conversation deleted in another tab no longer shows 「AI 正在思考…」 for ever.
- A sync no longer undoes a 確認 or a 分類 you made while it was running, and
  records on its 修改紀錄 when a new amount sends a 交易 back to 待確認.
- A sync no longer fails when a webhook records the same new 交易 first, or when a
  month is closed while it is running.
- A 交易 that passed on its own (自動) goes to 待確認 too when the bank changes its
  amount, with a 警示.
- A change the bank made to a 交易 of a closed month is written by the first sync
  after 解除關帳, however old the 交易 is, and its 警示 ends by itself.
- Two sides of a transfer are no longer kept as a pair once the bank changes the
  amount of one.
- A 交易 corrected with a 調整 keeps its new 分類 when the bank changes its amount
  after its month is reopened. It was split between the two, and could not be
  adjusted again. Each 調整 is taken back in the month it was made in, so no tax
  year keeps half of it.
- A change the bank takes back while the month is still closed ends its 警示.
- A payout still on its way when its Stripe account is taken out of
  `STRIPE_ACCOUNTS` is not counted as income a second time.
- No false 餘額不一致 警示 when a sync read the bank's balance but could not read
  the 交易 behind it, or could not read the balance at all.
- "Not found" from Mercury fails the sync. It read as "no such accounts", or as
  the end of an account's 交易.
- Of two syncs at once, the one that ends last no longer puts back an older
  balance, or an older list of accounts. A 交易 a webhook records as 已入帳 while a
  sync is running stays so.
- An import that was cut short starts again when Mercury no longer goes on from
  where it stopped.
- With very many 交易 in 待確認, after a first import say, saving a 規則 or a sync
  no longer fails for asking the database too often. A 規則 files 100 of them at
  once, and the next sync the rest.
- A 交易 that a 固定對應 or a 規則 files is no longer sent to the AI when the sync
  that recorded it was cut off in between.
- The 警示 of a 提醒事項 says 剩 7 天以內; it said 剩不到 7 天 with exactly 7 left. One
  about a 交易 without a payee says （無對象） where it left a gap.
- One account that cannot be read no longer stops the ones after it. 立刻同步 goes
  on with the others, counts what they brought, and says when something is left
  instead of 全部完成, that the AI did not answer, or how many 交易 it is not asked
  about any more after three tries.
- Stripe and Treasury: what arrives while a long import is under way is read when
  it ends, and a sync that failed halfway, was cut short or ran beside another one
  leaves no 交易 unread. The first sync after this update reads each account's
  whole listing once.
- A month whose 關帳 was cut off before its files were stored has a 警示, which ends
  when the month is reopened.
- Two 關帳 sent at once no longer show an error, and store the files and send the
  mail once. A 交易 that arrives at that moment keeps the month open.
- After a restore into a new database, the daily backup no longer goes on
  exporting the old one.
- Two installations in one Cloudflare account no longer share Workflows when only
  `name` was changed.
- A deployment stops when staging has production's database, bucket or name, or
  answers at an address of production's, and when a site without a custom domain
  sends mail but has no `SITE_URL`. One to production also stops when `app/` has a
  file that is not in this repository (a migration left there was applied), or a
  change that git was told not to look at.
- A private repository made from the template ignores `.env` and `.dev.vars`
  files.
- A job that was cut off reads as failed on 總覽 and 紀錄 after 15 minutes, not as
  running until it is run again, and the next daily run raises its 警示.
- 設定: a number left empty is refused. AI 信心度門檻 and the number of 交易 for
  the ticked 規則 box were saved as 0.
- The 描述 of a 新增交易 (500 characters) and the reason for 解除關帳 (300) are
  limited by the server too, not only by the page.
- A form that gets no answer (the connection is gone, the sign-in has expired)
  says so and can be sent again. It did nothing. Pressing twice sends once.
- A 分類 picked in the 交易 list that is refused or gets no answer goes back to the
  saved one. The list kept showing the one that was not saved.
- 新增科目 on the 會計科目 page closes its dialog and shows the new 會計科目. The
  dialog stayed open, as if nothing had been saved.
- A message to the AI assistant that is refused keeps its text and its files.
- The progress of 立刻同步 and of an AI assistant's answer goes on after a read of
  it that failed. 重新整理 at its end reloads the page it is on, not 總覽.
- 即時同步 on 總覽 reads 沒有啟用 only when neither Mercury's webhook nor a Stripe
  account's is set up. It looked at Mercury's alone.
- The AI assistant and the tag in the sidebar call the data the Mercury
  sandbox's only where it is, not in every environment that has a name.
- A link to a 停用 會計科目 (from 紀錄, or a confirmed 提案) leads to where it is
  listed.
- The 待確認 chip in the 交易 list leads to that 交易's card, however many wait.
- The tabs of the 交易 list mark the one whose list is shown, and 待確認 there no
  longer counts 交易 still 處理中.
- 確認全部有把握的 no longer says that a card you had just confirmed by itself was
  not confirmed.
- 提醒事項: a button, or another 類別, leads back to the tab it was pressed on,
  with the list and the counts as they are now.
- A reason the system gives for a 分類 no longer reads as the AI's.
- 來源 on a 交易's page is a name (Mercury, Stripe or 手動), not the stored code, and
  紀錄 has a colon between Stripe and what became of its event.
- 紀錄 says Claude or OpenAI when the AI in 設定 was changed. It showed the stored
  codes.
- The column 銀行餘額日期 on 對帳 is called by what it shows, a day. It was
  銀行餘額時間.
- A text that speaks of a button calls it what the button says: 調整分類 for a
  closed month, and 標記已申請延期 on 提醒事項, where the note on Form 5472 now
  sends you (it is in the reminder mail too, which has no such button).
- 設定 says that the 封存信 of December also has the year's 交易, that the 狀態信
  goes out when the day's jobs are done, not every day, and why one goes out
  every Monday also with 有事要處理才寄.
- On a phone a long button takes two lines, and so does the long name of a file
  attached to a message. They left the screen.
- 6045 利息費用 names line 16c of Schedule C. From tax year 2026 on, line 16b is
  the interest of a vehicle loan; up to 2025 it was other interest, and the IRS
  對應 says that too. One you wrote yourself stays as it is. When it proposes a
  會計科目, the AI assistant is no longer given line 27a as the example, which is
  another deduction now.
- 流出 above the 交易 list has no minus sign, like the one on 總覽.
- A field has one name: the 描述 of a 交易 was called 說明 in 新增交易 and on the AI
  assistant's cards, and the 說明 of a 提醒事項 was called 備註 in 紀錄.
- A 交易 whose 分類 you changed no longer shows the 信心度 of the AI's suggestion
  beside 你 in 分類來源.
- 紀錄 calls a field what its form calls it. Six of 設定 had another name there
  (公司成立日 was 成立日, 到期前幾天開始提醒 was 提前提醒天數), and so had 優先順序,
  重複方式 and 分類來源.
- On a phone each amount on 對帳 has its name: 帳上餘額, 銀行餘額 or 差額. So has what
  stood without one on the cards of 提醒事項, 規則 and 會計科目: a day, an amount, a
  count, the 優先順序.
