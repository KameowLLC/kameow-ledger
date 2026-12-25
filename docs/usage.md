# Usage

This guide names the pages and buttons as they are in English. The pages start in
Traditional Chinese; [the switch](#language) is at the bottom of the sidebar.

| Page | 繁體中文 | For |
| --- | --- | --- |
| Overview | 總覽 | How things stand and what needs doing |
| AI assistant | AI 指令 | Asking about the books; proposals from an invoice or a sentence |
| Transactions | 交易 | Every transaction, with its receipts, note and history |
| Review | 待確認 | Confirming or correcting categories |
| Reports | 報表 | Profit and loss, and the owner transactions for Form 5472 |
| Reconciliation | 對帳 | Whether the books agree with the bank |
| Month-end close | 關帳 | Locking a month |
| Reminders | 提醒事項 | Filings, renewals and subscriptions |
| Categories | 會計科目 | What each category means, and its code |
| Rules | 規則 | Which transactions get a category by themselves |
| Accounts | 帳戶 | Where the money is |
| Settings | 設定 | The company, the AI, reminders and mail |
| Activity | 紀錄 | The history of syncs, webhooks and every change |

The [glossary](GLOSSARY.md) defines the terms, in Chinese and in English.
[ai-guide.md](ai-guide.md) says more about each page and which to read first, in
Chinese; the AI assistant reads the same file.

## First steps

1. In Settings, enter your name, your personal account names and the company's
   formation date. Transactions with those names always wait for you, and the
   deadlines are worked out from the date.
2. On Overview, press “Sync now”. The first import starts at the day each account
   was opened and runs in the background; you can close the page.
3. In Review, confirm or correct what was suggested. Check “Always use this
   category for this payee” to turn a confirmation into a rule.
4. When a month is over, close it on the Month-end close page.

## Language

The switch at the bottom of the sidebar (on a phone, the globe at the top right)
changes the pages, the mails, and what an AI answers and gives as its reasons. It
is one setting for the ledger, so it holds on every device. It changes nothing in
the books, and you can switch back at any time.

There are nine: Traditional Chinese, Simplified Chinese, English, Japanese,
Korean, Spanish, Portuguese (Brazil), French and German. Amounts and dates are
written the same in each of them (`$1,234.56`, `2026-03-05`). This guide is in
English only.

What was already written stays as it was:

- your own words, such as notes and the names of categories you added or changed;
- what a bank, Stripe or an AI wrote;
- the names on a proposal you have decided on;
- what an adjustment, a renewal or a confirmed proposal wrote into the books at
  the time.

## How a transaction is categorized

In this order; the first that applies wins:

1. **Fixed mapping**: types the source is sure of, such as transfers, interest
   and Stripe fees.
2. **Your rules**: conditions on the payee, description, GL code, type, card,
   Stripe product, direction or amount. One you add or change also files what
   still waits in Review: up to 100 transactions at once, the rest with the next
   sync.
3. **AI**: a suggestion with a confidence and a reason. It always waits in
   Review, however confident the AI is.

Two settings change how the cards in Review look, never what is confirmed:

- **AI confidence threshold** (default 0.85): a suggestion below it is marked “AI
  unsure” and listed first.
- **Confirmations before “Always use this category for this payee” is checked**
  (default 2): how many transactions of a payee you must have confirmed under the
  same category.

A card that passes both, and is not a large amount, is marked “Looks right”. The
button “Confirm all marked ‘Looks right’” confirms those cards at once, exactly
as shown, and makes no rules. Cards that changed since the page was opened are
skipped.

**You decide on what you see.** If something changes while its page or card is
open, your button writes nothing and the form says what changed: the bank
corrected an amount or a payee, a rule filed the transaction elsewhere, or
another tab edited the transaction, a rule, a category or the settings. Reload,
look, and press it again. The AI assistant's cards do the same.

## Bookkeeping rules

- **Dates are in Wyoming time.** A bank or card transaction is dated by when it
  posted, a pending one by when it was created. Months, years and reports use
  that date.
- **Bank accounts are filled by the sync only.** The one thing you enter
  yourself is an owner-paid expense, something you paid personally. It must be an
  expense or an asset, on a real day that is not in the future, and at most
  $1,000,000,000.00.
- **Closed months do not change.** To correct one, record an adjustment: a pair
  that sums to zero, reversing the current category and filing the new one. A
  second adjustment starts from where the first left it. A note can still be
  edited.
- **An adjustment moves an amount, not money.** Profit and loss shows it in the
  month you made it. The cash flow does not count it, and the owner transactions
  count the corrected transaction once, in the year it happened
  ([ADR 13](adr/0013-two-readings-of-the-books.md)).
- **The bank can change a transaction after you did.** Your category and note
  stay. A new amount sends it to Review with an alert, also when it had passed on
  its own, unless its month is closed: then nothing is written, and an alert says
  what the bank wanted. Reopen the month, and the next sync writes the change. If
  adjustments had corrected the transaction, each is taken back by another pair on
  its own day (today, if that month is closed), so its month reads as if it had
  not been made, and the transaction is booked under the category they left it in.
- **Late transactions are kept.** One dated in a closed month is recorded today,
  with its own date in `source_date`, and raises an alert.
- **Refunds are new transactions** on the day they arrive. Filed under the
  category of the original expense, they offset it. Refunds to customers go to
  4100.
- **Foreign currency** is recorded in the US dollars Mercury charged. The
  original amount and rate stay in the bank data of the transaction.
- **Stripe is recorded gross.** A $20.00 payment with a $0.88 fee gives +$20.00
  of income and −$0.88 under 6020, so the year matches Form 1099-K. The payout
  to Mercury is an internal transfer (8000), paired on both sides. A payment
  with sales tax waits for you: there is no sales-tax account yet.
- **There is no general journal.** Depreciation and year-end adjustments are
  left to your accountant ([ADR 7](adr/0007-no-general-journal.md)).

## Closing a month

Month-end close lists what an open month still needs: nothing left in Review or
Uncategorized, every account's transactions read to the end, and its balance
equal to the one the bank last reported, after the month was over. A month that
cannot be closed has its button disabled.

While a balance does not agree, each sync reads that account's transactions again
from the beginning, so one that was missed comes in by itself.

An account that is no longer there (closed at Mercury, or taken out of
`STRIPE_ACCOUNTS`) is marked “Disabled”, and an alert says what balance it was
left at. It is not synced or compared anymore, and does not keep a month from
closing. One closed at Mercury is read once more first, and a transaction still
pending by then comes in when Mercury posts it. When Mercury lists no bank
account at all, or answers that it has no list of cards or of Treasury, the sync
fails and names the account; 7 days after its last balance it counts as gone.

Closing stores the month's transactions and profit and loss as CSV in R2, under
`archives/YYYY-MM/`. December also stores the whole year and the owner
transactions for Form 5472.

- Those files are the month's snapshot; the reports are always computed live.
- Closing a month again after reopening it overwrites its files. Closing another
  month of a year whose December is closed rewrites the year's files.
- If storing fails or is interrupted, the month is still closed and Overview
  shows an alert. Reopen and close the month to store the files again.
- Download them from R2 in the Cloudflare dashboard, or export the same CSV
  from Reports and Transactions.

## Receipts

Upload receipts on a transaction's page: JPEG, PNG, WebP, HEIC or PDF, up to
10 MB each and 20 per transaction. The type is judged by content, not by file
name. An upload is all or nothing: if one file is refused, none is stored. Closed
months accept receipts too.

Files are in R2 under `receipts/`. The daily backup holds the database only, not
these files. A deleted receipt is moved to `receipts-deleted/`, not erased.

## Reminders

Reminders works out these deadlines from the formation date:

- **Form 5472 with pro forma Form 1120**: April 15 for the year before, moved
  past weekends and DC holidays. After filing Form 7004, press “Mark as
  extended” to move it to October 15.
- **Wyoming annual report**: the first day of the formation month, from the year
  after formation.
- **Months not closed**: from the 15th of the following month.

Add your own, once or repeating monthly, quarterly or yearly. They show 30 days
ahead (a setting) and turn red 7 days before.

The Subscriptions tab needs no upkeep: it lists payees charged about once a
month, at least three times in 13 months and within the last 45 days. For yearly
renewals, which are too rare for that, use “Find renewals” in the AI assistant.

The dates are reminders only; the IRS and the state decide.

## The AI assistant

AI assistant is a chat about your books. Type a question or attach invoices and
receipts (up to 5 files a message). It answers in the background, so you can
leave the page. Buttons under a new conversation fill in common requests without
sending them.

It can read transactions, reports, balances, rules, reminders and settings. It
cannot write. When something should change it shows a **proposal card**, whose
fields you can edit, and nothing happens until you confirm it:

- record an owner-paid expense from an invoice or a sentence; one invoice can
  become several;
- attach an invoice to the transaction it belongs to;
- confirm or re-file a transaction, edit its note, or ask the AI to categorize
  it again;
- add or change a reminder, a category or a rule.

One message makes at most 20 proposals and uses its tools at most 50 times.
Past that the AI answers with what it has; decide on those cards, then ask it to
go on.

It never deletes or voids anything. Each card says what confirming would do now,
and confirming runs the same checks as the pages do. If what it would change has
moved in the meantime, nothing is written and the card stays open.

Two requests use figures the program works out, not the AI:

- **Check recurring charges**: subscriptions whose price changed, that are new,
  that stopped, or that were charged twice, in the last 90 days.
- **Find renewals**: payees charged once or rarely in 13 months that look like
  yearly or quarterly renewals, each as a proposed reminder. A payee you answer
  “Dismiss” is never proposed again.

Links in answers open only inside the site. Any other address is shown as plain
text, so instructions hidden in an invoice cannot send data out through a link.

A conversation is deleted, with its files, 7 days after you last used it.
Anything you confirmed stays.

## AI settings

Settings chooses the AI provider, Claude (default) or OpenAI. It needs that
provider's key; see [Deployment](deployment.md#deploy). There is no automatic
fallback to the other one.

| Provider | Key | Model | Default |
| --- | --- | --- | --- |
| Claude | `ANTHROPIC_API_KEY` | `AI_MODEL` | `claude-opus-5-5` |
| OpenAI | `OPENAI_API_KEY` | `OPENAI_MODEL` | `gpt-6.2-sol` |

Categorization reads the setting on every call. A conversation keeps the
provider it started with. To go through Cloudflare AI Gateway, set
`ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL`.

When a call fails, transactions stay in Review with an alert, and a conversation
shows the reason with a “Try again” button. After three calls without a usable
answer the sync stops asking about a transaction and says so: file it yourself, or
ask again on its card. An HTTP error shows as its status and the provider's error
code, never the provider's message, which can quote part of the key.

## What is sent to the AI

Only what is listed here, and only to the provider in use. `src/ai-view.ts`
shapes it and `test/ai-view.test.ts` pins the fields, so sending one more fails
the tests until this section changes ([ADR 1](adr/0001-what-the-ai-sees.md)).

**Never sent**: account and routing numbers, addresses, Mercury links and
attachment names, check numbers, raw bank data, API keys, Stripe customer data
(which is not stored either).

**Ids**: only this system's own ids of transactions, reminders and rules.
Accounts go by name; when there are several cards or Treasury accounts, the name
ends with the first 4 characters of the Mercury account id. Two exceptions, both
in a rule's conditions: the Mercury id of a counterparty, or the Stripe id of a
product, that no transaction names anymore. A rule set on a card shows the last
4 characters of the card's id.

**Language**: every call names the language of the pages. The instructions are in
Chinese; the names and descriptions the ledger came with are sent in the language
of the pages.

OpenAI requests set `store: false`, and files travel inside the request.

### Categorization

Up to 20 transactions a call:

- every active category: code, name, kind, description;
- for each transaction: id, date, amount, direction, account name and type,
  payee, description, and up to 5 categories you confirmed for that payee;
- from Mercury, 8 clues of at most 120 characters: transaction type,
  counterparty nickname, category, category name, GL code, merchant category,
  foreign currency, kinds of related transactions;
- from Stripe, 2 clues: the type and the product names. Payments with sales tax
  are not sent;
- from Treasury, only types without a fixed mapping, with the type as the only
  clue; the description holds Mercury's text and the security's name;
- the hint, when you ask for a new suggestion (at most 300 characters):
  yours, or one the AI assistant wrote on its card and you confirmed unchanged.
  The second is marked as the AI's and is only a clue, since it can come from an
  invoice.

### AI assistant

Each message sends:

- [ai-guide.md](ai-guide.md) (with what the pages call each thing, when they are
  not in Chinese), a note when the data is the Mercury sandbox's, and every
  active category;
- today's date, the state of the proposals, your text, the attached files (a
  HEIC by name only), and the conversation so far, tool results included.

And what its tools read, when it uses them:

- **Transaction search**: the number found, money in and out, what the
  adjustments add up to; for each, id, date, account name, payee, description,
  amount, category (with the original one if adjusted), review state, status,
  number of receipts, note.
- **One transaction**: also its source, account type, the AI's reason and
  confidence, whether its month is closed, what can be done with it, the clues
  above, Mercury's status, times, failure reason, currency conversion and
  missing-receipt flag, related transactions (id, date, amount, payee), receipts
  (name, type, time), and its last 10 changes.
- **Reports**: the period; amounts and counts by category; totals; assets;
  uncategorized; number waiting; the owner transactions.
- **Accounts**: name, type, active or not, balance, number of transactions.
- **Rules**: id, conditions as the page words them, category, priority, flags,
  hits; the GL code table with counts; Stripe product names with counts.
- **Reminders**: open ones (id, name, due date, days left, kind, repeat, note),
  the last 10 completed (id, name, due date, completion time), subscriptions
  (payee, monthly amount, last charge, category) and their total.
- **Recurring charges**: the findings, with payee, account name, category,
  amounts and dates, and the id of each transaction.
- **Categories**: all of them, inactive included, with every field of the page.
- **System status**: each month's counts and whether it is closed; open alerts
  (their text can name accounts, payees, amounts and dates); the settings,
  including the company name, formation date and owner names.
- **Renewal candidates**: up to 150 payees, with the cleaned and the original
  name, last category, count, last date and amount, smallest and largest amount,
  median days between charges, and the last 12 dates.

## Mail

Optional; see [Deployment](deployment.md#mail). Every mail goes only to
`STATUS_EMAIL_TO`, and each kind can be turned off in Settings.

- **Status**: after the daily run, when something needs attention, and every
  Monday regardless. If mail stops entirely, the system may have stopped. It can
  be set to daily or never.
- **Reminders**: when a reminder comes within its notice period, 7 days before,
  when overdue, then every 7 days.
- **Month closed**: the month's figures, with the CSV files attached.
- **Weekly backup**: the latest daily backup of the week. **The attachment is the
  whole database**, with Mercury's raw data, which can include other parties'
  bank details. Protect that mailbox, or turn this mail off. Above 15 MB, a note
  saying where the file is goes out instead.
