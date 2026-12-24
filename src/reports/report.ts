// The reports, always worked out live from the 已入帳 交易. The P&L reads the books as booked, the 股東往來 as they count
// now (src/ledger/readings.ts).
import { OWNER_5472 } from "../category-roles";
import type { Category } from "../categories";
import { said } from "../i18n";
import { rowInWords } from "../ledger/query";
import { asBooked, countedNow } from "../ledger/readings";
import type { Txn } from "../ledger/write";

export interface ReportLine {
  code: string;
  name: string;
  cents: number;
  count: number;
}

export interface Report {
  from: string;
  to: string;
  income: ReportLine[];
  expenses: ReportLine[];
  totals: { income_cents: number; expense_cents: number; net_cents: number };
  /** 資本支出 (the asset kind): not an expense */
  capex_cents: number;
  /** The 內部轉帳 added up: 0 when both sides fall in the period; not 0 for a while when a transfer crosses its end */
  transfer_cents: number;
  uncategorized: { count: number; cents: number };
  needs_review: number;
}

export async function buildReport(db: D1Database, from: string, to: string): Promise<Report> {
  const { results } = await db
    .prepare(
      `SELECT c.code, c.name, c.kind, SUM(t.amount_cents) AS cents, COUNT(*) AS count,
         SUM(t.review_status = 'needs_review') AS review
       FROM ${asBooked("t")} JOIN categories c ON c.code = t.category_code
       WHERE t.txn_date BETWEEN ? AND ?
       GROUP BY c.code ORDER BY c.sort_order`,
    )
    .bind(from, to)
    .all<{ code: string; name: string; kind: Category["kind"]; cents: number; count: number; review: number }>();

  const r: Report = {
    from, to, income: [], expenses: [],
    totals: { income_cents: 0, expense_cents: 0, net_cents: 0 },
    capex_cents: 0, transfer_cents: 0, uncategorized: { count: 0, cents: 0 }, needs_review: 0,
  };
  for (const { name, ...row } of results) {
    r.needs_review += row.review;
    if (row.kind === "income") {
      // Refunds (4100) are negative, so they reduce the income by themselves
      r.income.push({ code: row.code, name: said(name), cents: row.cents, count: row.count });
      r.totals.income_cents += row.cents;
    } else if (row.kind === "expense") {
      // Money out is negative and shown as positive; a supplier's refund is positive and reduces the expense by itself
      r.expenses.push({ code: row.code, name: said(name), cents: -row.cents, count: row.count });
      r.totals.expense_cents += -row.cents;
    } else if (row.kind === "asset") r.capex_cents += -row.cents;
    else if (row.kind === "transfer") r.transfer_cents += row.cents;
    else if (row.kind === "suspense") r.uncategorized = { count: row.count, cents: row.cents };
  }
  r.expenses.sort((a, b) => b.cents - a.cents);
  r.totals.net_cents = r.totals.income_cents - r.totals.expense_cents;
  return r;
}

export interface OwnerDetail {
  id: string;
  txn_date: string;
  source: Txn["source"];
  payee_raw: string | null;
  description: string | null;
  category_code: string;
  /** The 會計科目 it was booked in; another than `category_code` once a 調整 moved it */
  booked_category_code: string;
  amount_cents: number;
  account_name: string;
  owner_paid: number;
}

export interface Owner5472 {
  from: string;
  to: string;
  contribution_cents: number;
  distribution_cents: number;
  loan_in_cents: number;
  loan_out_cents: number;
  owner_paid_cents: number;
  reimbursement_cents: number;
  details: OwnerDetail[];
}

export type OwnerLine = "contribution" | "distribution" | "loan_in" | "loan_out" | "owner_paid" | "reimbursement";
/** The lines whose amount is money coming in; the others count what went out. */
const OWNER_LINE_IN: OwnerLine[] = ["contribution", "loan_in"];

/** Which line of the 股東往來 a detail is counted on; null for one that is on none. */
export function ownerLine(d: Pick<OwnerDetail, "owner_paid" | "category_code" | "amount_cents">): OwnerLine | null {
  if (d.owner_paid) return "owner_paid";
  if (d.category_code === OWNER_5472.contribution) return "contribution";
  if (d.category_code === OWNER_5472.distribution) return "distribution";
  if (d.category_code === OWNER_5472.loan) return d.amount_cents >= 0 ? "loan_in" : "loan_out";
  if (d.category_code === OWNER_5472.reimbursement) return "reimbursement";
  return null;
}

/** Its 分類 was corrected with a 調整 after its month was closed. */
export const ownerCorrected = (d: Pick<OwnerDetail, "category_code" | "booked_category_code">) => d.category_code !== d.booked_category_code;

/**
 * The 股東往來, for the accountant who fills in Form 5472: figures and the 交易 behind them, without saying which box each
 * belongs in. Form 5472 asks what happened with the owner in a year, so each 交易 counts once, in the year it happened,
 * under the 會計科目 it is filed under now, also when a 調整 of a later year put that right (ADR 0013).
 */
export async function buildOwner5472(db: D1Database, from: string, to: string): Promise<Owner5472> {
  const { results } = await db
    .prepare(
      `SELECT t.id, t.txn_date, t.source, t.payee_raw, t.description, t.category_code, t.booked_category_code, t.amount_cents, a.name AS account_name, (a.kind = 'owner') AS owner_paid
       FROM ${countedNow("t")} JOIN money_accounts a ON a.id = t.account_id JOIN categories c ON c.code = t.category_code
       WHERE t.txn_date BETWEEN ? AND ? AND (c.is_5472 = 1 OR a.kind = 'owner')
       ORDER BY t.txn_date, t.id`,
    )
    .bind(from, to)
    .all<OwnerDetail>();
  const o: Owner5472 = { from, to, contribution_cents: 0, distribution_cents: 0, loan_in_cents: 0, loan_out_cents: 0, owner_paid_cents: 0, reimbursement_cents: 0, details: results.map(rowInWords) };
  for (const d of results) {
    const line = ownerLine(d);
    if (line) o[`${line}_cents`] += OWNER_LINE_IN.includes(line) ? d.amount_cents : -d.amount_cents;
  }
  return o;
}
