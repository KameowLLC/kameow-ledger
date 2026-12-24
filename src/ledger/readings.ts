// The two readings of the books. Whatever adds up 交易 reads one of them, and says which by its FROM:
// - `asBooked` (照記的): every 已入帳 row in its month, under the 會計科目 it was booked in, a 調整's two rows included. A
//   closed month keeps its figures and a correction shows in the month it was made. The P&L reads this (ADR 0007).
// - `countedNow` (現在算在哪): each 已入帳 交易 once, on its own date, under the 會計科目 its 調整 left it in. A 調整's two
//   rows moved no money, so they are not in it. Everything that asks what happened reads this: 股東往來, the cash flow,
//   a payee's history, the pairing of transfers (ADR 0013).
// A 調整 itself is explained in src/ledger/write.ts; that is also where one is written.

/**
 * SQL: the effective 分類 of the 交易 `t` (the transactions alias), the 會計科目 its amount sits in once its 調整 are
 * counted: its own 分類 until a 調整 moves it, then the latest 調整's. A 調整 reverses the effective 分類 and books the
 * new one, so corrections chain, and over the 交易 and its 調整 the effective 分類 is the one 會計科目 whose amounts do
 * not sum to 0. It is found from those sums, as the P&L adds them, not from the 調整's times, which two 調整 in the same
 * millisecond would share. A sum of 0 says nothing: a 交易 of $0 is in its own 分類 (it has no 調整, `txnBlockers`, or
 * they were taken back when the source changed it to $0).
 */
export const effectiveCategorySql = (t: string) =>
  `COALESCE((SELECT a.category_code FROM transactions a
     WHERE a.adjusts_txn_id = ${t}.id AND a.status = 'posted' AND a.category_code != ${t}.category_code
     GROUP BY a.category_code HAVING SUM(a.amount_cents) = ${t}.amount_cents AND SUM(a.amount_cents) != 0), ${t}.category_code)`;

/** SQL condition: the row `t` is a 交易 of its own, not one of the two rows of a 調整. */
export const ownTxnSql = (t: string) => `${t}.adjusts_txn_id IS NULL`;

/** The columns of a 交易 the reading as it counts now passes on as they are; `category_code` it works out. */
const AS_THEY_ARE = [
  "id", "account_id", "source", "external_id", "txn_date", "source_date", "source_ts", "amount_cents", "payee_raw", "payee_norm", "description", "review_status",
  "classified_by", "ai_confidence", "ai_reason", "ai_attempts", "linked_txn_id", "note", "raw_json", "created_at", "updated_at", "updated_by",
];

/** SQL table, as `t`: the books as booked. Its columns are those of `transactions`. */
export const asBooked = (t: string) => `(SELECT * FROM transactions WHERE status = 'posted') ${t}`;

/**
 * SQL table, as `t`: the books as they count now. `category_code` is the effective 分類 and `booked_category_code` the
 * one the 交易 was booked in, which differs only once a 調整 moved it.
 */
export const countedNow = (t: string) =>
  `(SELECT ${AS_THEY_ARE.map((c) => `x.${c}`).join(", ")}, ${effectiveCategorySql("x")} AS category_code, x.category_code AS booked_category_code
     FROM transactions x WHERE x.status = 'posted' AND ${ownTxnSql("x")}) ${t}`;
