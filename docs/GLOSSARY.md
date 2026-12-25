# Glossary

Domain terms used in the pages, code, docs and issues. The product's terms are
Chinese; use those words and do not invent English synonyms. The words in quotes
are the pages' own in English (`src/i18n/en.ts`): an English text on a page, in
a mail or in the user guide uses them and no others. The other languages each
have one word for a term too: the one its text has in their file of `src/i18n/`.
Table and column names are in `migrations/`.

**交易** ("transaction", `transactions`): one movement of money on one account,
in integer cents (`amount_cents`), positive when money comes in. Its `status` is
`pending` (處理中, "Pending"), `posted` (已入帳, "Posted") or `void` (已作廢,
"Voided").

**帳戶** ("account", `money_accounts`): where money sits. `kind = 'bank'` for
Mercury and Stripe accounts, `'owner'` for 股東代墊. One that Mercury or Stripe no
longer lists is 已停用 ("disabled"): its 交易 stay, and nothing is synced or
compared.

**會計科目** ("category", `categories`): what a 交易 is filed under, by a
four-digit code. 9999 is 待分類.

**分類** ("category"; the act: "categorize"): the 會計科目 of a 交易, and the act of
choosing it. `classified_by` says who chose: 固定對應 (`fixed`), a 規則
(`rule:<id>`), an AI (`ai:<model>`) or the owner (`user`).

**固定對應** ("fixed mapping"): the 分類 the program is sure of from the source's
own type, such as interest or a transfer.

**規則** ("rule", `rules`): conditions the owner set; a 交易 that meets them gets
the 規則's 分類.

**待確認** ("Needs review", `review_status = 'needs_review'`; the page: "Review"):
a 交易 waiting for the owner. Every 分類 by an AI waits here.

**待分類** ("Uncategorized", 9999): a 交易 with no 分類 yet.

**對帳** ("Reconciliation"), **餘額核對** ("balance check"): comparing an
account's 帳上餘額 ("book balance"), the sum of its 已入帳 交易, with the balance
the bank reports. It waits until every 交易 behind that balance has been read
(交易還沒讀完, "Not all imported yet", until then).

**內部轉帳** ("internal transfer", 8000): money moved between the company's own
accounts. Its two sides are paired by `linked_txn_id`.

**關帳** ("close"; the page: "Month-end close", `period_locks`): locking a month.
Its 交易 no longer change; 解除關帳 ("Reopen") unlocks it, with a reason.

**調整** ("adjustment", `adjusts_txn_id`): the correction of a 交易 in a closed
month: a pair of 交易 that sums to zero, reversing the 分類 as it stands and
filing the new one.

**照記的** (as booked) and **現在算在哪** (as it counts now): the two ways the
books are read ([ADR 13](adr/0013-two-readings-of-the-books.md)). As booked,
every row counts in its month, a 調整's two included: the P&L. As it counts now,
each 交易 counts once, on its own date, under the 會計科目 its 調整 left it in:
股東往來, the cash flow and the rest.

**股東代墊** ("owner-paid expense"): a company expense the owner paid personally,
recorded manually on the owner account.

**股東往來** ("owner transactions"): the 3xxx 會計科目, money between the owner
and the company, which Form 5472 reports.

**你** ("you"): the owner, the one person who uses an installation, in every text they
read. 負責人 is what an AI is told of them, and 股東 is only a word of accounting:
股東代墊, 股東往來 and the names of the 3xxx 會計科目.

**AI 指令** ("AI assistant", `src/command/`): the chat page. Its tools read, or
store a 提案.

**提案** ("proposal", `command_proposals`): a change the AI 指令 suggests. Nothing
happens until the owner confirms it, and only as its card showed it.

**提醒事項** ("reminder", `deadlines`): a due date: a filing, the state's annual
report, a renewal.

**警示** ("alert", `alerts`): something that needs the owner's attention, shown on
總覽 until it is resolved.

**紀錄** ("Activity", `audit_log`, `sync_runs`, `webhook_events`): the history of
syncs, jobs, webhooks and every change.
