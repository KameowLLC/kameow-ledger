import { conditionEnded, conditionHolds, conditionHoldsOnlyFor } from "../alerts";
import { bookBalanceSql, readToBalanceSql } from "./accounts";
import { INTERNAL_TRANSFER } from "../category-roles";
import { nearPayout, payoutArrivalDay } from "../classify/stripe-deposit";
import { kept, msg, said, type Message } from "../i18n";
import { addDays, bizDate, fmtMoney, nowIso } from "../lib/util";
import { countedNow } from "./readings";
import type { Txn } from "./write";

interface OpenTransfer {
  id: string;
  account_id: string;
  txn_date: string;
  /** The day the source gave it: a 交易 that arrived after its month was closed is recorded today (txn_date) */
  source_date: string;
  amount_cents: number;
  source: Txn["source"];
  raw_json: string | null;
}

/**
 * Pairs the two sides of each 內部轉帳: 交易 that count as 8000 now (`countedNow`, so one of a closed month adjusted to
 * 8000 is paired like any other), not paired yet, on different accounts, of opposite amounts and at most 5 days apart,
 * and only when each is the other's single candidate. The days are those the source gave, so a side that arrived after
 * its month was closed, recorded today, still meets the other; a Stripe payout is measured from the day it reaches the
 * bank, by the rule that filed its Mercury side (nearPayout in src/classify/stripe-deposit.ts).
 */
export async function pairTransfers(db: D1Database, today = bizDate()): Promise<{ paired: number; unmatched: number }> {
  // A pair one side of which no longer counts as a 內部轉帳 (the owner filed it as something else, say, as for a Stripe
  // deposit put back in 待確認 with 8000 suggested, or a 調整 moved it), or whose amounts no longer cancel out (the source
  // changed one), is a pair no more: both sides are unlinked, and what is still on 8000 looks for another side below.
  const { results: broken } = await db
    .prepare(
      `SELECT t.id, t.linked_txn_id FROM transactions t
       WHERE t.linked_txn_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM ${countedNow("n")} JOIN transactions o ON o.id = n.linked_txn_id AND o.amount_cents = -n.amount_cents
                         WHERE n.id = t.id AND n.category_code = '${INTERNAL_TRANSFER}')`,
    )
    .all<{ id: string; linked_txn_id: string }>();
  for (const b of broken) {
    await db
      .prepare("UPDATE transactions SET linked_txn_id = NULL, updated_at = ? WHERE id IN (?, ?) AND linked_txn_id IN (?, ?)")
      .bind(nowIso(), b.id, b.linked_txn_id, b.id, b.linked_txn_id)
      .run();
  }
  const { results: open } = await db
    .prepare(
      `SELECT t.id, t.account_id, t.txn_date, t.source_date, t.amount_cents, t.source, t.raw_json FROM ${countedNow("t")} JOIN money_accounts a ON a.id = t.account_id
       WHERE t.category_code = '${INTERNAL_TRANSFER}' AND t.linked_txn_id IS NULL AND a.kind = 'bank'
       ORDER BY t.txn_date, t.id`,
    )
    .all<OpenTransfer>();
  const close = (a: OpenTransfer, b: OpenTransfer) => {
    const arrives = payoutArrivalDay(a) ?? payoutArrivalDay(b);
    if (arrives) return nearPayout(payoutArrivalDay(a) ? b.source_date : a.source_date, arrives);
    return b.source_date >= addDays(a.source_date, -5) && b.source_date <= addDays(a.source_date, 5);
  };
  const near = (a: OpenTransfer, b: OpenTransfer) => a.id !== b.id && a.account_id !== b.account_id && a.amount_cents === -b.amount_cents && close(a, b);
  const used = new Set<string>();
  let paired = 0;
  for (const a of open) {
    if (used.has(a.id)) continue;
    const cands = open.filter((b) => !used.has(b.id) && near(a, b));
    if (cands.length !== 1) continue;
    const b = cands[0];
    // 對方也只能有 a 這一個候選，否則不明確，留給人看
    if (open.filter((x) => !used.has(x.id) && near(b, x)).length !== 1) continue;
    const now = nowIso();
    await db.batch([
      db.prepare("UPDATE transactions SET linked_txn_id = ?, updated_at = ? WHERE id = ?").bind(b.id, now, a.id),
      db.prepare("UPDATE transactions SET linked_txn_id = ?, updated_at = ? WHERE id = ?").bind(a.id, now, b.id),
    ]);
    used.add(a.id).add(b.id);
    paired++;
  }
  // Still unmatched after 7 days. Every other transfer_unmatched 警示 ends here: its transaction was paired,
  // recategorized or voided.
  const cutoff = addDays(today, -7);
  const unmatched = new Map<string, Message>();
  for (const t of open) {
    if (used.has(t.id) || t.txn_date > cutoff) continue;
    unmatched.set(t.id, msg("{date} 的內部轉帳 {amount} 超過 7 天沒有配到另一邊。如果對方不是公司自己的帳戶，請改分類。", { date: t.txn_date, amount: fmtMoney(t.amount_cents) }));
  }
  await conditionHoldsOnlyFor(db, "transfer_unmatched", unmatched);
  return { paired, unmatched: unmatched.size };
}

/**
 * What comparing an account's 帳上餘額 with the bank's latest reported balance says now:
 * - no_balance: the bank has reported none yet;
 * - unread: the 交易 behind that balance have not all been read (an import is under way, or the listing failed), so the
 *   two cannot be compared yet;
 * - matched, mismatched: compared.
 */
export type BalanceResult = "no_balance" | "unread" | "matched" | "mismatched";

export interface BalanceRow {
  account_id: string;
  name: string;
  /** deposit / credit / treasury / stripe */
  subtype: string;
  book_cents: number;
  source_cents: number | null;
  /** 銀行回報餘額的時間 */
  source_balance_at: string | null;
  result: BalanceResult;
  /** The last day a stored 餘額核對 found them in agreement. */
  last_matched: string | null;
}

/** The account's two balances were compared: `matched` or `mismatched`. */
export const compared = (b: Pick<BalanceRow, "result">) => b.result === "matched" || b.result === "mismatched";

/** SQL: the accounts 餘額核對 covers, the active bank accounts (deposit, credit card, Treasury). The one definition. */
const RECONCILED_ACCOUNTS = "a.kind = 'bank' AND a.active = 1";

/**
 * The current status of every account 餘額核對 covers: its 帳上餘額 (the opening balance plus every 已入帳 交易 of the
 * account), the bank's latest reported balance, and what comparing them says now. The close check and the pages read
 * this; reconcileBalances stores it as the day's row of daily_balances.
 */
export const bookBalances = async (db: D1Database): Promise<BalanceRow[]> => (await balancesAsKept(db)).map((r) => ({ ...r, name: said(r.name) }));

/** The same rows, each account's name as the database has it. */
async function balancesAsKept(db: D1Database): Promise<BalanceRow[]> {
  const { results } = await db
    .prepare(
      `SELECT r.account_id, r.name, r.subtype, r.book_cents, r.source_cents, r.source_balance_at,
         CASE WHEN r.source_cents IS NULL THEN 'no_balance' WHEN r.is_read THEN iif(r.book_cents = r.source_cents, 'matched', 'mismatched') ELSE 'unread' END AS result,
         (SELECT MAX(date) FROM daily_balances d WHERE d.account_id = r.account_id AND d.book_balance_cents = d.source_balance_cents) AS last_matched
       FROM (SELECT a.id AS account_id, a.name, a.subtype, a.source_balance_cents AS source_cents, a.source_balance_at,
               ${bookBalanceSql()} AS book_cents, ${readToBalanceSql("a")} AS is_read
             FROM money_accounts a WHERE ${RECONCILED_ACCOUNTS}) r
       ORDER BY r.name`,
    )
    .all<BalanceRow>();
  return results;
}

/**
 * 餘額核對: stores each account's two balances as the day's row of daily_balances, and raises balance_mismatch while they
 * differ. An account whose 交易 are not all read yet is left for the round that reads them: nothing is stored, and a 警示
 * from before stays. So is one whose balance the bank did not report since `since` (the round's start), as its list could
 * not be read: a 交易 the webhook recorded meanwhile is not in the balance from before. Returns the accounts it checked.
 */
export async function reconcileBalances(db: D1Database, today = bizDate(), since = ""): Promise<BalanceRow[]> {
  const rows = (await balancesAsKept(db)).filter((r) => r.result !== "unread" && (r.source_balance_at ?? "") >= since);
  for (const r of rows) {
    await db
      .prepare(
        `INSERT INTO daily_balances (date, account_id, book_balance_cents, source_balance_cents) VALUES (?, ?, ?, ?)
         ON CONFLICT(date, account_id) DO UPDATE SET book_balance_cents = excluded.book_balance_cents, source_balance_cents = excluded.source_balance_cents`,
      )
      .bind(today, r.account_id, r.book_cents, r.source_cents)
      .run();
    if (r.result === "matched") {
      await conditionEnded(db, "balance_mismatch", r.account_id);
    } else if (r.result === "mismatched") {
      const bank = r.source_cents!;
      const says = { account: kept(r.name), book: fmtMoney(r.book_cents), bank: fmtMoney(bank), difference: fmtMoney(r.book_cents - bank) };
      await conditionHolds(db, "balance_mismatch", r.account_id, r.last_matched
        ? msg("{account} 餘額不一致：帳上 {book}，銀行 {bank}，差 {difference}。最後一次一致是 {date}。", { ...says, date: r.last_matched })
        : msg("{account} 餘額不一致：帳上 {book}，銀行 {bank}，差 {difference}。從未一致過。", says));
    }
  }
  return rows;
}
