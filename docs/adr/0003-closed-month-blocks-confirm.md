# 3. A closed month blocks confirming

Date: 2026-12-09 · Status: accepted

## Context

Hard rule 2 says a closed month does not change: a correction to it is a 調整, never an edit. The ledger write module
held that for a 交易's amount, date, 會計科目, status and account, and the database triggers of migration 0001 back
it up for those columns. `review_status` was left out. `confirmTxn` had no closed-month check, so a 交易 in a closed
month could still move from 待確認 or 自動通過 (`auto`) to 已確認, through the 確認 route or the 儲存並確認 form sent
directly, and no trigger stopped it.

Closing a month requires that none of its 已入帳 交易 is 待確認, so the gap is narrow: in practice it is an `auto`
交易 that the owner confirms after the close. The question was whether hard rule 2 covers the review status too.

## Decision

The owner decided that **confirming (待確認 or 自動通過 → 已確認) is blocked in a closed month, like every other
change**. The review status of a 交易 in a closed month is part of the closed record.

- `src/ledger/write.ts` refuses it with a 409, `YYYY-MM 已關帳，不能確認`, for every path that confirms: `confirmTxn`,
  the owner's review (`reviewTxn`, the 確認 and 儲存並確認 routes) and the correction (`correctCategory`).
- Migration 0018 adds `trg_txn_locked_review`, the same second line of defence the other columns have: an UPDATE that
  changes `review_status` of an 已入帳 交易 in a closed month aborts with `period locked`.
- The note is still not an accounting field and can still change after the close.
- A 交易 confirmed before the close stays confirmed; confirming it again changes nothing and is not an error.

## Consequences

- To confirm a 交易 in a closed month, the owner unlocks the month (with a reason, in the 操作紀錄), confirms, and
  closes it again; to correct its 分類, a 調整 as before.
- A 交易 that waits in 自動通過 when its month closes stays that way in the closed record.
- Nothing in the system moves a closed month's review status on its own: automatic 分類 skips closed months, and a
  bank change to a closed month's 交易 raises a 警示 instead of writing.
