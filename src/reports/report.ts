// 報表一律從 transactions 即時算出，只計入已入帳（posted）的交易。
import { OWNER_5472 } from "../category-roles";
import type { Category } from "../categories";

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
  /** 資本支出（asset 類），不計入費用 */
  capex_cents: number;
  /** 內部轉帳的加總。同一期間內轉出轉入都入帳時是 0；跨期間的轉帳會暫時不是 0 */
  transfer_cents: number;
  uncategorized: { count: number; cents: number };
  needs_review: number;
}

export async function buildReport(db: D1Database, from: string, to: string): Promise<Report> {
  const { results } = await db
    .prepare(
      `SELECT c.code, c.name, c.kind, SUM(t.amount_cents) AS cents, COUNT(*) AS count,
         SUM(t.review_status = 'needs_review') AS review
       FROM transactions t JOIN categories c ON c.code = t.category_code
       WHERE t.status = 'posted' AND t.txn_date BETWEEN ? AND ?
       GROUP BY c.code ORDER BY c.sort_order`,
    )
    .bind(from, to)
    .all<{ code: string; name: string; kind: Category["kind"]; cents: number; count: number; review: number }>();

  const r: Report = {
    from, to, income: [], expenses: [],
    totals: { income_cents: 0, expense_cents: 0, net_cents: 0 },
    capex_cents: 0, transfer_cents: 0, uncategorized: { count: 0, cents: 0 }, needs_review: 0,
  };
  for (const row of results) {
    r.needs_review += row.review;
    if (row.kind === "income") {
      // 退款（4100）是負數，會自動抵減收入
      r.income.push({ code: row.code, name: row.name, cents: row.cents, count: row.count });
      r.totals.income_cents += row.cents;
    } else if (row.kind === "expense") {
      // 支出是負數，取負號後呈現；廠商退款是正數，會自動抵減
      r.expenses.push({ code: row.code, name: row.name, cents: -row.cents, count: row.count });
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
  payee_raw: string | null;
  description: string | null;
  category_code: string;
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

/**
 * 股東往來摘要，給會計師填 Form 5472 用。
 * 系統只列數字和明細，不判斷該填在表上的哪一格。
 */
export async function buildOwner5472(db: D1Database, from: string, to: string): Promise<Owner5472> {
  const { results } = await db
    .prepare(
      `SELECT t.id, t.txn_date, t.payee_raw, t.description, t.category_code, t.amount_cents, a.name AS account_name, (a.kind = 'owner') AS owner_paid
       FROM transactions t JOIN money_accounts a ON a.id = t.account_id JOIN categories c ON c.code = t.category_code
       WHERE t.status = 'posted' AND t.txn_date BETWEEN ? AND ? AND (c.is_5472 = 1 OR a.kind = 'owner')
       ORDER BY t.txn_date, t.id`,
    )
    .bind(from, to)
    .all<OwnerDetail>();
  const o: Owner5472 = { from, to, contribution_cents: 0, distribution_cents: 0, loan_in_cents: 0, loan_out_cents: 0, owner_paid_cents: 0, reimbursement_cents: 0, details: results };
  for (const d of results) {
    const line = ownerLine(d);
    if (line) o[`${line}_cents`] += OWNER_LINE_IN.includes(line) ? d.amount_cents : -d.amount_cents;
  }
  return o;
}
