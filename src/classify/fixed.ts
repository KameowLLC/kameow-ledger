// 固定對應, the first stage of 分類: the kinds of Mercury and Stripe 交易 whose 會計科目 the source already settles. Read
// from what the source sent (raw_json, through mercuryFacts or stripeFacts), so a 交易 gets the same answer on arrival
// and whenever 規則 are re-applied. The engine (src/classify/engine.ts) sequences the stages.
import { BANK_FEES, INTEREST_INCOME, INTERNAL_TRANSFER, MARKET_VALUE_CHANGE, PAYMENT_FEES, REFUNDS, UNCATEGORIZED } from "../category-roles";
import type { MercuryFacts } from "../sync/mercury-facts";
import type { StripeFacts } from "../sync/stripe-facts";

/** 固定對應 for the kinds of 交易 of the bank accounts and the card. */
export const FIXED: Readonly<Record<string, string>> = { internalTransfer: INTERNAL_TRANSFER, treasuryTransfer: INTERNAL_TRANSFER, interestPayment: INTEREST_INCOME };

/**
 * 固定對應 for Treasury transaction types. A type not in the table (fund purchases and sales, maturities, reversals,
 * manual adjustments) has none: a 規則 may file it; with no 規則 it goes to the AI for a suggestion like any 待分類
 * 交易, and the suggestion waits in 待確認 for the owner.
 */
export const TREASURY_FIXED: Readonly<Record<string, string>> = {
  depositComplete: INTERNAL_TRANSFER, depositCanceled: INTERNAL_TRANSFER, depositFailed: INTERNAL_TRANSFER, depositReturned: INTERNAL_TRANSFER,
  withdrawalPosted: INTERNAL_TRANSFER, withdrawalCanceled: INTERNAL_TRANSFER, withdrawalFailed: INTERNAL_TRANSFER, withdrawalReturned: INTERNAL_TRANSFER,
  sweepInPosted: INTERNAL_TRANSFER, sweepOutPosted: INTERNAL_TRANSFER,
  interestPosted: INTEREST_INCOME, interestCanceled: INTEREST_INCOME, dividendPosted: INTEREST_INCOME, dividendCanceled: INTEREST_INCOME,
  couponPosted: INTEREST_INCOME, couponCanceled: INTEREST_INCOME,
  mercuryFeePosted: BANK_FEES, mercuryFeeFailed: BANK_FEES, mercuryFeeRefunded: BANK_FEES, mercuryFeeCanceled: BANK_FEES,
  valuationChangePosted: MARKET_VALUE_CHANGE,
};

/**
 * 固定對應 for Stripe balance transactions, by Stripe's reporting category (ADR 0011 §7); the fee 交易 of a payment or a
 * dispute is a fee too. A payment (charge) has none: a 規則 or the AI files it. The reversals go where what they
 * reverse went.
 */
export const STRIPE_FIXED: Readonly<Record<string, string>> = {
  fee: PAYMENT_FEES,
  refund: REFUNDS, refund_failure: REFUNDS,
  dispute: REFUNDS, dispute_reversal: REFUNDS,
  payout: INTERNAL_TRANSFER, payout_reversal: INTERNAL_TRANSFER,
};

/** The 固定對應 of a Stripe 交易, from its facts; null when it has none (a payment, or a category not in the table). */
export function stripeFixedCategory(f: Pick<StripeFacts, "part" | "reportingCategory">): string | null {
  if (f.part === "fee") return PAYMENT_FEES;
  return f.reportingCategory && Object.hasOwn(STRIPE_FIXED, f.reportingCategory) ? STRIPE_FIXED[f.reportingCategory] : null;
}

/**
 * Every 會計科目 the 分類 engine files a 交易 under on its own: the targets of both tables, and 待分類. None of them
 * can be deactivated (`src/categories.ts` checks this set), so a new target is protected without a second list.
 */
export const SYSTEM_ASSIGNED: ReadonlySet<string> = new Set([...Object.values(FIXED), ...Object.values(TREASURY_FIXED), ...Object.values(STRIPE_FIXED), PAYMENT_FEES, UNCATEGORIZED]);

/** The 固定對應 of a 交易, from its Mercury facts; null when its kind has none (or it did not come from Mercury). */
export function fixedCategory(f: Pick<MercuryFacts, "isTreasury" | "kind">): string | null {
  const table = f.isTreasury ? TREASURY_FIXED : FIXED;
  return f.kind && Object.hasOwn(table, f.kind) ? table[f.kind] : null;
}
