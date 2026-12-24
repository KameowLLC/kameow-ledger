# 13. The books are read in two ways: as booked, and as they count now

Date: 2026-12-24 · Status: accepted

## Context

A correction of a closed month is a 調整: two more rows, dated today, that take the amount out of one 會計科目 and put it
into another (rule 2). The P&L adds up every row, so the closed month keeps its figures and the correction shows in the
month it was made (ADR 7). Every other figure asks a different question: what happened. For that, the two rows are not
money that moved, and the 交易 belongs where the 調整 left it.

Each reader wrote those conditions into its own SQL. Six did it right and four did not: a $5,000 loan corrected to a
contribution was reported for Form 5472 as a contribution, a loan received and a loan paid back, $5,000 each; and the
cash flow, the totals of the 交易 list and its 沒有收據 tab counted a 調整's rows as money in and out.

## Decision

- **`src/ledger/readings.ts` holds the two readings, and a reader names one in its `FROM`.** *As booked*
  (`asBooked`): every 已入帳 row, in its month, under the 會計科目 it was booked in. *As it counts now* (`countedNow`):
  each 已入帳 交易 once, on its own date, under the 會計科目 its 調整 left it in; a 調整's rows are not there.
- **The P&L, and the income and expenses on 總覽, read the books as booked.** Everything else reads them as they count
  now: 股東往來, the cash flow, a payee's history, the subscriptions, the pairing of transfers and payouts.
- **股東往來 counts a corrected 交易 in the year it happened**, not in the year of the 調整. Form 5472 is an information
  return about that year's dealings with the owner, and the 調整 is not one of them. The page says how many were
  corrected, and the CSV says from what.
- **The 交易 list shows 調整 apart from money in and out.** Its net is still the sum of its rows, so a list opened from a
  line of the P&L adds up to that line.

## Alternatives

- *股東往來 in the year of the 調整, like the P&L.* A closed year's figures would never move, but the year of the
  correction would report a dealing that did not happen in it, and the year it did happen would stay wrong.
- *Storing the effective 分類 on the 交易.* Faster to read, but a closed month's row would change, which rule 2 and the
  database's triggers forbid.

## Consequences

- A 調整 made next year can change the 股東往來 of a closed year, although not its P&L. If the return was already
  filed, the owner and the accountant decide whether to amend it.
- Files archived when a month was closed keep the figures of that day (ADR 6).
- A reader that needs a row as it is stored (a page about one 交易, a write) reads `transactions` itself. A test keeps
  the condition that tells a 調整's rows apart out of every module but this one.
