# 11. A Stripe account is an account of the ledger

Date: 2026-12-17 · Status: accepted (decided with the owner, 2026-12-17; the details chosen by Claude confirmed 2026-12-21, see the last section)

## Context

A company can take card payments through Stripe, for example sponsorship (a Payment Link where the payer chooses the
amount) or product sales. Stripe deducts its fee and pays the net out to Mercury, and the ledger sees only that payout, as a
Mercury deposit from Stripe. So:

- income is booked **net** (the seed description of 4000 said so), and the year's income does not match the gross
  amount on Stripe's Form 1099-K;
- Stripe's fees never reach 6020 (佣金與平台手續費);
- sponsorship cannot be told apart from sales, nor one product from another.

## Decision

Stripe is read the way Mercury is: each Stripe account is an account of the ledger, synced from Stripe's API, and each
Stripe balance transaction becomes a 交易 of it. The ledger records only money (payments, fees, refunds, disputes,
payouts); orders, customers and stock stay in Stripe, which remains their record.

### 1. A Stripe account is a `money_accounts` row

`source` and `subtype` are `stripe`, `external_id` the Stripe account ID (`acct_…`), opening balance 0 on the
day the Stripe account was created. One row per configured Stripe account; a second account is a second row.

### 2. `kind = 'bank'`

A Stripe balance is money the company holds with a payment company, as a Mercury balance is with a bank, so it is
`kind = 'bank'`: 餘額核對, 關帳前檢查 and `pairTransfers` apply to it unchanged. (Chosen by Claude, confirmed by the owner 2026-12-21.)

### 3. Configuration

One optional Worker secret, `STRIPE_ACCOUNTS`: a JSON list of `{ name, key, webhookSecret? }`, one entry per Stripe
account. `key` is a restricted, read-only key. Keys never reach D1, logs, backups or 警示; a malformed secret raises a
警示 that names the problem, never the value. Without the secret nothing changes. Staging uses test-mode keys.

### 4. Gross, fee, and everything else

A payment (charge) gives two 交易: its gross amount (payee 「Stripe」, description its product names) and, when the fee
is not 0, minus the fee (「Stripe 手續費」). A dispute gives two the same way: the amount withdrawn and its fee. Any
other balance transaction (refund, payout, adjustment…) gives one 交易 of its net amount. The external ID of a 交易 is
the balance transaction ID (`txn_…`), of its fee `txn_…:fee`. The book balance of the Stripe account then equals
Stripe's. A payment with several products stays one 交易: it is not split by line item.

### 5. Dates in Wyoming time

A Stripe 交易 is dated by the balance transaction's `created`, in Wyoming time (`bizDate`), as a Mercury 交易 is.
(Chosen by Claude, confirmed by the owner 2026-12-21.)

### 6. The balance compared is available + pending

餘額核對 compares the book balance with Stripe's `available + pending` in USD: every balance transaction counts in the
book as soon as it exists, whether or not Stripe has made its funds available yet. A balance in another currency raises
a 警示. (Chosen by Claude, confirmed by the owner 2026-12-21.)

### 7. 固定對應 by reporting category

`STRIPE_FIXED` files by Stripe's `reporting_category`: fees (and the fee 交易 of a payment or a dispute) → 6020,
`refund` and `dispute` → 4100, `payout` → 8000. 6020 becomes a system 會計科目 (`PAYMENT_FEES`) so it cannot be
deactivated. A payment has no 固定對應: it goes to a 規則 or the AI.

The owner's decision named fees, refunds, the amount withdrawn for a dispute and payouts, and said other types (Stripe
adjustments, a dispute won back, …) get no 固定對應 but a 規則 or the AI. The build also files the reversals
where what they reverse went: `refund_failure` and `dispute_reversal` → 4100, `payout_reversal` → 8000, so a dispute won
back reduces 4100 instead of waiting for a 規則. The owner confirmed this on 2026-12-21; it replaces that part of the
original decision.

### 8. The 「Stripe 商品」 規則 condition

A 規則 can match a payment by product, stored as the Stripe product ID so a renamed product keeps its 規則. It holds when
the payment has at least one product and every product of it is that product. A payment whose products lead to
different 會計科目 by 規則 waits in 待確認. Products are read from Checkout Session line items (Payment Links), else
invoice lines, else none.

### 9. What raw_json keeps (no customer data)

The `raw_json` of a Stripe 交易 holds only: `reporting_category`, `type`, `amount`, `fee`, `net`, `currency`,
`created`, `available_on`, the source object ID, the payment's products (`[{ id, name }]`), its Payment Link ID, its
payout ID and `amount_tax`; and three the ledger adds: `part` (which 交易 of the balance transaction this is:
`gross`, `fee` or `net`), `livemode` (from the key, for the dashboard link) and a payout's `arrival_date` (for the
Mercury side of the payout, §12). No customer name, email, address, card or IP is stored. The ledger needs none of them, and
what is not stored cannot leak through a backup, an email or the AI.

### 10. What the AI is sent

For a Stripe 交易 the AI is sent its type, product names, amount and date, and the account's name only. The
guide says so.

### 11. A payment with sales tax waits with a 警示

A payment with `amount_tax > 0` gets no 規則 and no AI: it stays 待分類 and raises a 警示. The ledger has no sales-tax
liability 會計科目 yet, and filing the whole amount as income would be wrong; the owner decides.

### 12. The Mercury side of a payout

An incoming Mercury 交易 from Stripe whose amount equals a Stripe payout not yet paired (`arrival_date` within ±5 days)
is filed 8000 by a 固定對應 ahead of 規則, and `pairTransfers` pairs it with the payout. With at least one Stripe
account configured, a Mercury deposit from Stripe that matches no payout gets no 規則 and waits in 待確認, so an old
「Stripe → income」 規則 never counts a payout as income again.

The ±5 days run from the payout's `arrival_date` (not its `created` day) to the deposit's own date, and
`pairTransfers` measures a payout the same way, so a deposit filed 8000 against a payout is paired with it; the
payout's 分類 read is the effective one (after any 調整). A payout recorded by the webhook files a waiting deposit as
the sync does. One module, `src/classify/stripe-deposit.ts`, holds the rule.

A deposit that matches a payout is 8000 also after its Stripe account was taken out of the settings (added 2026-12-25):
the last payout is often still on its way then, and its income is in the books. Only a deposit that matches none goes to
the 規則 again once no Stripe account is in use.

### 13. Deposits already filed as income

When Stripe is first connected, a Mercury deposit from Stripe that matches a payout and is filed as anything but 8000
goes back to 待確認 with 8000 suggested (open month), or gets an 調整 proposal (closed month). Nothing is confirmed
without the owner (hard rules 2 and 3).

### 14. The webhook is optional

`/webhooks/stripe/:account` is built like the Mercury webhook: signature, 300-second window, replay record, a daily cap,
nothing without a secret. It writes nothing from the event body; it reads the object again from Stripe's API. The daily
sync stays the backstop.

### 15. Stripe is read before Mercury

Every round of the daily sync and of 「立刻同步」 reads Stripe first, then Mercury, so that a payout is in the ledger
before the Mercury deposit it explains (§12).

### 16. Several Stripe accounts from the start

One `money_accounts` row per Stripe account (§1); adding an account means setting `STRIPE_ACCOUNTS` again with
`wrangler secret put`. It cannot be done from the site, and the keys never reach D1, so never the daily backup or the
weekly backup email.

### 17. A payment with no 規則 goes to the AI

A payment no 規則 files gets an AI suggestion and waits in 待確認, as any 交易 does (ADR 0009).
Sponsorship is a product like any other (its Payment Link has one), filed by a 「Stripe 商品」 規則.

### 18. Stripe Tax stays off

Collecting sales tax needs the CPA's answer and its own design (the ledger has no liability 會計科目); until then a taxed
payment waits (§11), so tax is never booked as income.

## Reasons

- **An account, not a list of payouts.** Only an account gives gross income, fees and refunds, each in its own 會計科目,
  with a balance that 餘額核對 and 關帳前檢查 can hold against Stripe's. The year's income then matches Form 1099-K.
- **The Mercury pattern.** Source interface with an in-memory fake, resumable paging, every write through
  `src/ledger/write.ts`: the closed-month, duplicate and audit rules hold for Stripe with no new path.
- **Product ID over name.** The owner renames products in Stripe; a 規則 must not break when they do.
- **No customer data.** The ledger is the company's books, not a customer list; keeping none removes a whole class of
  leak.

## Consequences

- 4000 holds gross income from Stripe; its seed description no longer says "net" (migration 0024).
- Every payment brings a fee 交易: 「Stripe 商品」 規則 should be set before sales grow, or 待確認 fills up.
- A new route skips sign-in (the Stripe webhook); AGENTS.md lists it.
- The migration rebuilds `money_accounts` and `transactions` (SQLite cannot alter a CHECK), keeping every index and
  trigger; the migration test compares them before and after.
- Sales tax, orders, customers, stock, splitting a payment by line item, non-USD Stripe balances and Stripe Connect are
  out of scope.

## Chosen by Claude, confirmed by the owner

The build chose these, and the owner confirmed them on 2026-12-21:

1. `kind = 'bank'` for a Stripe account (§2).
2. Dates in Wyoming time (§5).
3. `available + pending` as the balance compared (§6).
4. The reversals (`refund_failure`, `dispute_reversal` → 4100, `payout_reversal` →
8000) filed by 固定對應 (§7).
