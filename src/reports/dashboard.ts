// 總覽頁的數字：每月現金流入流出、收入費用，以及由此算出的月均淨流出和可撐月數。
import { shiftPeriod } from "../lib/util";

export interface MonthFlow {
  /** YYYY-MM */
  period: string;
  /** 銀行帳戶（含信用卡、Treasury）的流入，不含內部轉帳 */
  cash_in_cents: number;
  /** 銀行帳戶的流出（正數），不含內部轉帳 */
  cash_out_cents: number;
  income_cents: number;
  expense_cents: number;
}

export interface Dashboard {
  months: MonthFlow[];
  current: MonthFlow;
  /** 前幾個完整月份的平均淨流出（流出 − 流入）；淨流入時是 null */
  burn_cents: number | null;
  /** 算月均用了幾個完整月份 */
  burn_months: number;
}

/** 近 count 個月（含本月）的每月數字，最舊的在前。只算已入帳的交易。 */
export async function buildDashboard(db: D1Database, today: string, count = 6, burnMonths = 3): Promise<Dashboard> {
  const current = today.slice(0, 7);
  const first = shiftPeriod(current, -(count - 1));
  const { results } = await db
    .prepare(
      `SELECT substr(t.txn_date, 1, 7) AS period,
         SUM(CASE WHEN a.kind = 'bank' AND c.kind != 'transfer' AND t.amount_cents > 0 THEN t.amount_cents ELSE 0 END) AS cash_in_cents,
         SUM(CASE WHEN a.kind = 'bank' AND c.kind != 'transfer' AND t.amount_cents < 0 THEN -t.amount_cents ELSE 0 END) AS cash_out_cents,
         SUM(CASE WHEN c.kind = 'income' THEN t.amount_cents ELSE 0 END) AS income_cents,
         SUM(CASE WHEN c.kind = 'expense' THEN -t.amount_cents ELSE 0 END) AS expense_cents
       FROM transactions t JOIN money_accounts a ON a.id = t.account_id JOIN categories c ON c.code = t.category_code
       WHERE t.status = 'posted' AND t.txn_date BETWEEN ? AND ?
       GROUP BY 1`,
    )
    .bind(`${first}-01`, today)
    .all<MonthFlow>();
  const byPeriod = new Map(results.map((r) => [r.period, r]));
  const months: MonthFlow[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const period = shiftPeriod(current, -i);
    months.push(byPeriod.get(period) ?? { period, cash_in_cents: 0, cash_out_cents: 0, income_cents: 0, expense_cents: 0 });
  }
  // 月均淨流出只看完整月份，而且從第一個有交易的月份算起，開戶前的空白月份不算
  const full = months.slice(0, -1).slice(-burnMonths);
  const start = full.findIndex((m) => m.cash_in_cents || m.cash_out_cents);
  const used = start < 0 ? [] : full.slice(start);
  const net = used.reduce((s, m) => s + m.cash_out_cents - m.cash_in_cents, 0);
  return {
    months,
    current: months[months.length - 1],
    burn_cents: used.length && net > 0 ? Math.round(net / used.length) : null,
    burn_months: used.length,
  };
}
