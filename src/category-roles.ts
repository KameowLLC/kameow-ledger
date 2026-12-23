// The 會計科目 the code depends on, named by their role. Everything else about a 會計科目 (name, description,
// kind, is_5472) lives in the categories table; only these codes are written in the code, and only here.

import type { Txn } from "./ledger/write";

/**
 * 待分類: where a transaction waits until someone classifies it. Every transaction from the bank starts here, a
 * Treasury type with no 固定對應 and no 規則 stays here, and the final check falls back to it when the chosen
 * 會計科目 is missing or deactivated.
 *
 * 待分類 means 待確認: a transaction on it always waits for the owner. It cannot be confirmed as it is, its
 * 一律人工確認 cannot be turned off, and filing a transaction under any other 會計科目 is the owner's confirmation
 * (`ownerReviewStatus`).
 */
export const UNCATEGORIZED = "9999";

/** 內部轉帳: money between the company's own accounts. Out of 損益; 餘額核對 pairs the two sides. */
export const INTERNAL_TRANSFER = "8000";

/** 利息收入: interest, dividends and coupons; 固定對應 assigns it. */
export const INTEREST_INCOME = "4900";

/** 銀行手續費: Mercury's fees; 固定對應 assigns it to Treasury fees. */
export const BANK_FEES = "6910";

/** 投資市值變動: Treasury valuation changes; 固定對應 assigns it. It has no normal side. */
export const MARKET_VALUE_CHANGE = "4970";

/** 佣金與平台手續費: Stripe's fees; 固定對應 assigns it to a Stripe fee (ADR 0011 §7). */
export const PAYMENT_FEES = "6020";

/** 退款與折讓: refunds to customers, a contra-income 會計科目 (its normal side is debit). Stripe's refunds and disputes get it by 固定對應. */
export const REFUNDS = "4100";

/** The four 股東往來 buckets, one per line of the Form 5472 summary. All four are is_5472 in the categories table. */
export const OWNER_5472 = {
  /** 股東注資 */
  contribution: "3000",
  /** 股東提領 (contra-equity) */
  distribution: "3100",
  /** 股東借款, money in and out */
  loan: "3200",
  /** 代墊款還款 (contra-equity) */
  reimbursement: "3300",
} as const;

/** 軟體與雲端服務, the most common expense: the 會計科目 the new-transaction and new-rule forms start on. */
export const FORM_DEFAULT = "6200";

/** The review status of a transaction the owner files under `code`: 待分類 stays 待確認, any other 會計科目 is confirmed. */
export function ownerReviewStatus(code: string): Extract<Txn["review_status"], "needs_review" | "confirmed"> {
  return code === UNCATEGORIZED ? "needs_review" : "confirmed";
}
