# Usage

The pages are in Traditional Chinese, so this guide names them as the sidebar
does. Terms such as 交易 and 待確認 are defined in the [glossary](GLOSSARY.md).
What each page is for, and which to read first, is in
[ai-guide.md](ai-guide.md) (in Chinese; the AI command reads the same file).

## First steps

1. In 設定, enter your name, your personal account names and the company's
   formation date. 交易 with those names always wait for you, and the
   deadlines are worked out from the date.
2. On 總覽, press 立刻同步. The first import starts at the day each account was
   opened and runs in the background; you can close the page.
3. In 待確認, confirm or correct what was suggested. Tick
   「這個對象以後都這樣分」 to turn a confirmation into a 規則.
4. When a month is over, close it in 關帳.

## How a transaction is classified

In this order; the first that applies wins:

1. **Fixed mapping** (固定對應): types the source is sure of, such as transfers,
   interest and Stripe fees.
2. **Your rules** (規則): conditions on the payee, description, GL code, type,
   card, Stripe product, direction or amount. One you add or change also files
   what still waits in 待確認: up to 100 交易 at once, the rest with the next sync.
3. **AI**: a suggestion with a confidence and a reason. It always waits in
   待確認, however confident the AI is.

Two settings change how the cards in 待確認 look, never what is confirmed:

- **信心度門檻** (default 0.85): a suggestion below it is marked 「AI 沒把握」 and
  listed first.
- **確認筆數** (default 2): once you have confirmed that many 交易 of a payee
  under the same category, 「這個對象以後都這樣分」 starts ticked.

A card that passes both, and is not a large amount, is marked 「有把握」. The
button 「確認全部有把握的」 confirms those cards at once, exactly as shown, and
makes no rules. Cards that changed since the page was opened are skipped.

**You decide on what you see.** If something changes while its page or card is
open, your button writes nothing and the form says what changed: the bank
corrected an amount or a payee, a rule filed the 交易 elsewhere, or another tab
edited the 交易, a rule, a category or the settings. Reload, look, and press it
again. The AI command's cards do the same.

## Bookkeeping rules

- **Dates are in Wyoming time.** A bank or card 交易 is dated by when it posted,
  a pending one by when it was created. Months, years and reports use that date.
- **Bank accounts are filled by the sync only.** The one thing you enter by hand
  is 股東代墊, an expense you paid personally. It must be an expense or an asset,
  on a real day that is not in the future, and at most $1,000,000,000.00.
- **Closed months do not change.** To correct one, record a 調整: a pair that
  sums to zero, reversing the current category and filing the new one. A second
  調整 starts from where the first left it. A 備註 can still be edited.
- **A 調整 moves an amount, not money.** Profit and loss shows it in the month you
  made it. The cash flow does not count it, and 股東往來 counts the corrected 交易
  once, in the year it happened
  ([ADR 13](adr/0013-two-readings-of-the-books.md)).
- **The bank can change a 交易 after you did.** Your 分類 and 備註 stay. A new
  amount sends it to 待確認 with a 警示, also when it had passed on its own, unless
  its month is closed: then nothing is written, and a 警示 says what the bank
  wanted. Reopen the month, and the next sync writes the change. If 調整 had
  corrected the 交易, each is taken back by another pair on its own day (today, if
  that month is closed), so its month reads as if it had not been made, and the
  交易 is booked under the 分類 they left it in.
- **Late transactions are kept.** One dated in a closed month is recorded today,
  with its own date in `source_date`, and raises a 警示.
- **Refunds are new transactions** on the day they arrive. Filed under the
  category of the original expense, they offset it. Refunds to customers go to
  4100.
- **Foreign currency** is recorded in the US dollars Mercury charged. The
  original amount and rate stay in the bank data of the 交易.
- **Stripe is recorded gross.** A $20.00 payment with a $0.88 fee gives +$20.00
  of income and −$0.88 under 6020, so the year matches Form 1099-K. The payout
  to Mercury is an internal transfer (8000), paired on both sides. A payment
  with sales tax waits for you: there is no sales-tax account yet.
- **There is no general journal.** Depreciation and year-end adjustments are
  left to your accountant ([ADR 7](adr/0007-no-general-journal.md)).

## Closing a month

關帳 lists what an open month still needs: nothing left in 待確認 or 待分類, every
account's 交易 read to the end, and its balance equal to the one the bank last
reported, after the month was over. A month that cannot be closed has its button
disabled.

While a balance does not agree, each sync reads that account's 交易 again from the
beginning, so one that was missed comes in by itself.

An account that is no longer there (closed at Mercury, or taken out of
`STRIPE_ACCOUNTS`) is marked 已停用, and a 警示 says what balance it was left at. It
is not synced or compared any more, and does not keep a month from closing. One
closed at Mercury is read once more first, and a 交易 still 處理中 by then comes in
when Mercury posts it. When Mercury lists no bank account at all, or answers that
it has no list of cards or of Treasury, the sync fails and names the account;
7 days after its last balance it counts as gone.

Closing stores the month's 交易 and profit and loss as CSV in R2, under
`archives/YYYY-MM/`. December also stores the whole year and the owner
transactions for Form 5472.

- Those files are the month's snapshot; the reports are always computed live.
- Closing a month again after 解除關帳 overwrites its files. Closing another
  month of a year whose December is closed rewrites the year's files.
- If storing fails or is interrupted, the month is still closed and 總覽 shows a
  警示. Reopen and close the month to store the files again.
- Download them from R2 in the Cloudflare dashboard, or export the same CSV
  from 報表 and 交易.

## Receipts

Upload receipts on a 交易's page: JPEG, PNG, WebP, HEIC or PDF, up to 10 MB each
and 20 per 交易. The type is judged by content, not by file name. An upload is
all or nothing: if one file is refused, none is stored. Closed months accept
receipts too.

Files are in R2 under `receipts/`. The daily backup holds the database only, not
these files. A deleted receipt is moved to `receipts-deleted/`, not erased.

## Reminders

提醒事項 works out these deadlines from the formation date:

- **Form 5472 with pro forma Form 1120**: April 15 for the year before, moved
  past weekends and DC holidays. After filing Form 7004, press 「已申請延期」 to
  move it to October 15.
- **Wyoming annual report**: the first day of the formation month, from the year
  after formation.
- **Months not closed**: from the 15th of the following month.

Add your own, once or repeating monthly, quarterly or yearly. They show 30 days
ahead (a setting) and turn red 7 days before.

The 訂閱 tab needs no upkeep: it lists payees charged about once a month, at
least three times in 13 months and within the last 45 days. For yearly renewals,
which are too rare for that, use 偵測續約 in the AI command.

The dates are reminders only; the IRS and the state decide.

## The AI command

AI 指令 is a chat about your books. Type a question or attach invoices and
receipts (up to 5 files a message). It answers in the background, so you can
leave the page. Buttons under a new conversation fill in common requests without
sending them.

It can read 交易, reports, balances, rules, reminders and settings. It cannot
write. When something should change it shows a **proposal card** (提案), whose
fields you can edit, and nothing happens until you confirm it:

- record a 股東代墊 from an invoice or a sentence; one invoice can become several;
- attach an invoice to the 交易 it belongs to;
- confirm or re-file a 交易, edit its 備註, or ask the AI to classify it again;
- add or change a 提醒事項, a 會計科目 or a 規則.

One message makes at most 20 proposals and uses its tools at most 50 times.
Past that the AI answers with what it has; decide on those cards, then ask it to
go on.

It never deletes or voids anything. Each card says what confirming would do now,
and confirming runs the same checks as the pages do. If what it would change has
moved in the meantime, nothing is written and the card stays open.

Two requests use figures the program works out, not the AI:

- **週期性扣款檢查**: subscriptions whose price changed, that are new, that
  stopped, or that were charged twice, in the last 90 days.
- **偵測續約**: payees charged once or rarely in 13 months that look like yearly
  or quarterly renewals, each as a proposed 提醒事項. A payee you answer 「不要」
  is never proposed again.

Links in answers open only inside the site. Any other address is shown as plain
text, so instructions hidden in an invoice cannot send data out through a link.

A conversation is deleted, with its files, 7 days after you last used it.
Anything you confirmed stays.

## AI settings

設定 chooses the primary AI, Claude (default) or OpenAI. It needs that
provider's key; see [Deployment](deployment.md#deploy). There is no automatic
fallback to the other one.

| Provider | Key | Model | Default |
| --- | --- | --- | --- |
| Claude | `ANTHROPIC_API_KEY` | `AI_MODEL` | `claude-opus-5-5` |
| OpenAI | `OPENAI_API_KEY` | `OPENAI_MODEL` | `gpt-6.2-sol` |

Classification reads the setting on every call. A conversation keeps the
provider it started with. To go through Cloudflare AI Gateway, set
`ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL`.

When a call fails, 交易 stay in 待確認 with a 警示, and a conversation shows the
reason with a 重試 button. After three calls without a usable answer the sync
stops asking about a 交易 and says so: file it yourself, or ask again on its card.
An HTTP error shows as its status and the provider's error code, never the
provider's message, which can quote part of the key.

## What is sent to the AI

Only what is listed here, and only to the provider in use. `src/ai-view.ts`
shapes it and `test/ai-view.test.ts` pins the fields, so sending one more fails
the tests until this section changes ([ADR 1](adr/0001-what-the-ai-sees.md)).

**Never sent**: account and routing numbers, addresses, Mercury links and
attachment names, check numbers, raw bank data, API keys, Stripe customer data
(which is not stored either).

**Ids**: only this system's own ids of 交易, 提醒事項 and 規則. Accounts go by
name; when there are several cards or Treasury accounts, the name ends with the
first 4 characters of the Mercury account id. Two exceptions, both in a rule's
conditions: the Mercury id of a counterparty, or the Stripe id of a product,
that no 交易 names any more. A rule set on a card shows the last 4 characters of
the card's id.

OpenAI requests set `store: false`, and files travel inside the request.

### Classification

Up to 20 交易 a call:

- every active category: code, name, kind, description;
- for each 交易: id, date, amount, direction, account name and type, payee,
  description, and up to 5 categories you confirmed for that payee;
- from Mercury, 8 clues of at most 120 characters: transaction type,
  counterparty nickname, category, category name, GL code, merchant category,
  foreign currency, kinds of related transactions;
- from Stripe, 2 clues: the type and the product names. Payments with sales tax
  are not sent;
- from Treasury, only types without a fixed mapping, with the type as the only
  clue; the description holds Mercury's text and the security's name;
- the hint, when you ask for a new classification (at most 300 characters):
  yours, or one the AI command wrote on its card and you confirmed unchanged.
  The second is marked as the AI's and is only a clue, since it can come from an
  invoice.

### AI command

Each message sends:

- [ai-guide.md](ai-guide.md), a note when the data is the Mercury sandbox's, and
  every active category;
- today's date, the state of the proposals, your text, the attached files (a
  HEIC by name only), and the conversation so far, tool results included.

And what its tools read, when it uses them:

- **交易 search**: the number found, money in and out, what the 調整 add up to;
  for each, id, date, account name, payee, description, amount, category (with
  the original one if adjusted), review state, status, number of receipts, 備註.
- **One 交易**: also its source, account type, the AI's reason and confidence,
  whether its month is closed, what can be done with it, the clues above,
  Mercury's status, times, failure reason, currency conversion and
  missing-receipt flag, related 交易 (id, date, amount, payee), receipts (name,
  type, time), and its last 10 changes.
- **Reports**: the period; amounts and counts by category; totals; assets;
  uncategorized; number waiting; the owner transactions.
- **Accounts**: name, type, active or not, balance, number of 交易.
- **Rules**: id, conditions as the page words them, category, priority, flags,
  hits; the GL code table with counts; Stripe product names with counts.
- **提醒事項**: open ones (id, name, due date, days left, kind, repeat, note),
  the last 10 completed (id, name, due date, completion time), subscriptions
  (payee, monthly amount, last charge, category) and their total.
- **Recurring charges**: the findings, with payee, account name, category,
  amounts and dates, and the id of each 交易.
- **Categories**: all of them, inactive included, with every field of the page.
- **System status**: each month's counts and whether it is closed; open 警示
  (their text can name accounts, payees, amounts and dates); the settings,
  including the company name, formation date and owner names.
- **Renewal candidates**: up to 150 payees, with the cleaned and the original
  name, last category, count, last date and amount, smallest and largest amount,
  median days between charges, and the last 12 dates.

## Mail

Optional; see [Deployment](deployment.md#mail). Every mail goes only to
`STATUS_EMAIL_TO`, and each kind can be turned off in 設定.

- **Status**: after the daily run, when something needs attention, and every
  Monday regardless. If mail stops entirely, the system may have stopped. It can
  be set to daily or never.
- **Reminders**: when a 提醒事項 comes within its notice period, 7 days before,
  when overdue, then every 7 days.
- **Month closed**: the month's figures, with the CSV files attached.
- **Weekly backup**: the latest daily backup of the week. **The attachment is the
  whole database**, with Mercury's raw data, which can include other parties'
  bank details. Protect that mailbox, or turn this mail off. Above 15 MB, a note
  saying where the file is goes out instead.
