# 4. The close check compares the current balances, not the last 餘額核對

Date: 2026-12-09 · Status: accepted (the owner's decision)

## Context

Before a month is closed (關帳), the close check asks that every account 餘額核對 covers (the active bank accounts:
deposit, credit card, Treasury) agrees with the bank. Until now it read the last row the daily 餘額核對 stored in
`daily_balances`: the 帳上餘額 and the bank's balance as they were on that day.

The ledger keeps changing between two daily runs. The Mercury webhook records a 交易 as soon as the bank reports it,
and the owner can confirm or correct 交易 at any time. After such a change the 帳上餘額 is no longer the one the last
row holds, but the check still passed on that row. A month could therefore be closed on a balance the ledger no
longer had.

The check also read the clock itself to decide whether the month had ended, so neither the check nor closing could be
asked about a given day.

## Decision

The close check compares the **current** 帳上餘額 of each account with the bank's **latest reported** balance
(`money_accounts.source_balance_cents`, written by every sync), the same comparison the 對帳 page shows. It does not
read `daily_balances`.

- An account the bank has not reported a balance for blocks the close (「還沒有銀行餘額」).
- So does one whose 交易 have not all been read up to that balance, because its import is under way or its listing
  failed (「交易還沒讀完」, added 2026-12-24). The part that was read can add up to the balance while older 交易 are still
  missing: a Stripe account that pays everything out has a balance of 0 after every payout. The daily 餘額核對 leaves such
  an account out for the same reason, and raises no 警示 for it.
- So does one that agrees with a balance the bank reported before the month was over (added 2026-12-24). The two agree on
  the day of the balance, which says nothing of the days after it: when the syncs of the last days failed, their 交易 are
  in neither. The reason stands under the month, not among the accounts' (an earlier month can be closed), and one sync
  after the month's end clears it.
- An account its source no longer lists is left out (added 2026-12-24): it was closed at Mercury, or taken out of
  `STRIPE_ACCOUNTS`. No later sync can bring its balance, so it would keep every month from closing for good. The sync
  marks it 停用 and raises a 警示 once (`account_gone`), with the balance it was left at. It does so only when every
  account the source listed could be opened: one that could not may be any of the ledger's.
- One closed at Mercury and still listed is read once more first, from its beginning (added 2026-12-25): what was moved
  out of it last came after the last sync, and its other side would never find its pair. Its balance is not compared after
  that, so this reading is the last to show what a day's run cannot see. What is still 處理中 then, or was changed while
  its month was closed, every later sync asks for by its id.
- Mercury's documentation says neither whether a closed account stays in the list nor what a 404 means there. So a kind of
  account the ledger has in use and Mercury gives no list of (404, or no bank account at all) is a failed sync that names
  the account, until 7 days after its last balance; then it is gone. A page of a listing that answers 404 is a failure
  too, not its end, except for a closed account, which has no more to give.
- What a source said is kept with when it was asked: a run that ends after one that began later puts back neither an
  older balance nor an older list of accounts.
- An account whose 帳上餘額 differs from the bank's balance blocks the close, and the reason names both amounts and when
  the bank reported its balance. While it differs, every sync reads the account's listing from its beginning (added
  2026-12-25): what a day's run cannot see (a 交易 skipped because one above it left the listing, an older one changed)
  would otherwise keep every month from closing for good.
- A 交易 recorded after the last sync therefore blocks the close until the next sync brings a bank balance that
  includes it. This is intended: the ledger and the bank must agree on the state the month is closed in. The owner can
  sync at once from the 對帳 page instead of waiting for the daily run.
- "Agrees" and "which accounts are covered" are defined once, in 餘額核對 (`src/ledger/reconcile.ts`); the close check
  reads each account's current status from there.
- The check takes the day it is asked for. The month must have ended on that day; the routes pass today.

The comparison uses the current balances rather than the balances at the month's end: the balance Mercury reports
for an account is its current balance, and every 交易 of a later month is in both the ledger and that balance, so
agreement means every 交易 up to the day of that balance, those of the month being closed included, is in the ledger.

## Consequences

- `daily_balances` stays the history of 餘額核對 (the 對帳 page's 「最後一致」 and the `balance_mismatch` 警示); nothing
  else decides from it.
- Right after a webhook 交易 arrives, closing can fail until the next sync. The reason on the 關帳 page names the
  account that differs, both amounts, and when the bank reported its balance.
- Tests close a month by giving the day and a matching bank balance; they no longer insert `daily_balances` rows.
