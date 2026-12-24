// The one rule for the Mercury side of a Stripe payout (ADR 0011 §12): what a deposit from Stripe is, which payout
// it can be the other side of, the window and the day it is measured from, and which deposits the 分類 engine files.
// A Mercury deposit from Stripe whose amount is a Stripe payout not yet paired, arriving within 5 days of the day Stripe
// said the payout would reach the bank, is filed 8000 by 固定對應 ahead of 規則, and pairTransfers
// (src/ledger/reconcile.ts) pairs the two by the same window and day (nearPayout). That holds for a payout on its way
// when its Stripe account was taken out of the settings, too: its income is in the books already. With a Stripe account
// in use, a deposit from Stripe that matches no payout gets no 規則: an old 「Stripe → income」 規則 must not count a payout
// as income a second time. What happens once payouts are recorded is src/sync/stripe-deposits.ts (stripeTxnsRecorded).
import { INTERNAL_TRANSFER } from "../category-roles";
import { isAi, isAiSql } from "../ledger/provenance";
import { countedNow } from "../ledger/readings";
import type { Txn } from "../ledger/write";
import { addDays, bizDate } from "../lib/util";
import { mercuryFacts, mercurySql } from "../sync/mercury-facts";
import { stripeFacts } from "../sync/stripe-facts";

/** How many days a deposit may arrive before or after the day Stripe said the payout would reach the bank */
export const PAYOUT_ARRIVAL_DAYS = 5;

const STRIPE = /\bstripe\b/i;

/** A Mercury 交易 that brings money in from Stripe: its counterparty (or, without one, its payee) names Stripe. */
export function isStripeDeposit(t: Pick<Txn, "source" | "amount_cents" | "payee_raw" | "raw_json">): boolean {
  if (t.source !== "mercury" || t.amount_cents <= 0) return false;
  return STRIPE.test(mercuryFacts(t.raw_json).counterpartyName ?? t.payee_raw ?? "");
}

/**
 * SQL condition: the transactions row `t` may be a deposit from Stripe. A prefilter, broader than isStripeDeposit
 * (LIKE has no word boundary): a reader keeps only the rows isStripeDeposit accepts.
 */
export const maybeStripeDepositSql = (t: string) =>
  `${t}.source = 'mercury' AND ${t}.amount_cents > 0 AND COALESCE(${mercurySql.counterpartyName(mercurySql.safe(`${t}.raw_json`))}, ${t}.payee_raw) LIKE '%stripe%'`;

/**
 * A deposit nothing has filed yet (待分類, or an AI suggestion nobody confirmed): the 分類 engine files it. Any other
 * one, filed by a 規則 or the owner, is put right only with the owner's confirmation (src/sync/stripe-deposits.ts).
 */
export const awaitsFiling = (t: Pick<Txn, "classified_by" | "review_status">) =>
  t.review_status !== "confirmed" && (t.classified_by === null || isAi(t.classified_by));
/** SQL condition: awaitsFiling, on the transactions row `t` */
export const awaitsFilingSql = (t: string) => `${t}.review_status != 'confirmed' AND (${t}.classified_by IS NULL OR ${isAiSql(`${t}.classified_by`)})`;

/** At least one Stripe account is in use (STRIPE_ACCOUNTS is set and was synced). */
async function stripeConnected(db: D1Database): Promise<boolean> {
  return !!(await db.prepare("SELECT 1 AS x FROM money_accounts WHERE source = 'stripe' AND active = 1 LIMIT 1").first("x"));
}

/** The day a Stripe payout is matched from: the day Stripe said it would reach the bank (`arrival_date`, in Wyoming time). null for any other 交易. */
export function payoutArrivalDay(t: Pick<Txn, "source" | "raw_json">): string | null {
  if (t.source !== "stripe") return null;
  const f = stripeFacts(t.raw_json);
  if (f.reportingCategory !== "payout" || f.arrivalDate == null) return null;
  return bizDate(new Date(f.arrivalDate * 1000));
}

/** A deposit the bank gave on `depositDay` can be the Mercury side of a payout arriving on `arrives`. */
export const nearPayout = (depositDay: string, arrives: string) =>
  arrives >= addDays(depositDay, -PAYOUT_ARRIVAL_DAYS) && arrives <= addDays(depositDay, PAYOUT_ARRIVAL_DAYS);

/**
 * The Stripe payouts a deposit can be the Mercury side of: those that count as 8000 now, paired with this deposit
 * (`id`) or not yet, of the same amount (the payout's is negative), and nearPayout the deposit's own date (the bank's,
 * kept in source_date when it was recorded late). Their ledger ids, oldest first.
 */
export async function payoutsForDeposit(db: D1Database, t: Pick<Txn, "amount_cents" | "txn_date" | "source_date"> & { id?: string }): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT t.id, t.source, t.raw_json FROM ${countedNow("t")}
       WHERE t.source = 'stripe' AND t.amount_cents = ? AND t.category_code = '${INTERNAL_TRANSFER}' AND (t.linked_txn_id IS NULL OR t.linked_txn_id = ?)
       ORDER BY t.txn_date, t.id`,
    )
    .bind(-t.amount_cents, t.id ?? null)
    .all<Pick<Txn, "id" | "source" | "raw_json">>();
  const day = t.source_date ?? t.txn_date;
  return results
    .filter((p) => {
      const arrives = payoutArrivalDay(p);
      return arrives != null && nearPayout(day, arrives);
    })
    .map((p) => p.id);
}

/**
 * What the 分類 engine does with a 交易 as the Mercury side of a payout: "payout" when it is a deposit from Stripe and a
 * payout matches it (filed 8000 by 固定對應); "none" when none does and a Stripe account is in use (no 規則 files it);
 * null for any other 交易 (the engine goes on to 規則).
 */
export async function stripeDepositSide(db: D1Database, t: Txn): Promise<"payout" | "none" | null> {
  if (!isStripeDeposit(t)) return null;
  if ((await payoutsForDeposit(db, t)).length) return "payout";
  return (await stripeConnected(db)) ? "none" : null;
}
