// The 報表 page: profit and loss over a period picked from the usual ones (a row of buttons) or by year and month (or
// custom dates), whether that period is all
// closed, the 股東往來 for Form 5472, and the CSV downloads of both.
import type { FC } from "hono/jsx";
import { OWNER_5472 } from "../category-roles";
import { listOf, monthName, msg, rich, say, sentences, type Message } from "../i18n";
import { bizDate, fmtMoney } from "../lib/util";
import { ownerCsvRows, pnlCsvRows } from "../reports/csv";
import { loadPeriodPicker, presetRange, reportRange, type PeriodPicker } from "../reports/period";
import { buildOwner5472, buildReport, ownerCorrected, ownerLine, type Owner5472, type OwnerLine, type Report } from "../reports/report";
import { Money, PageHead, Tabs, Tiles } from "../views/ui";
import { csv, page, pageRoutes } from "./page";

export interface ReportsPage {
  picker: PeriodPicker;
  report: Report;
  owner: Owner5472;
  /** The day the page is for: which of the usual periods the one shown is */
  today: string;
}

/** The period the query picks (on this day), its profit and loss and its 股東往來. */
export async function loadReports(db: D1Database, q: Record<string, string | undefined>, today: string): Promise<ReportsPage> {
  const picker = await loadPeriodPicker(db, q, today);
  const [report, owner] = await Promise.all([buildReport(db, picker.from, picker.to), buildOwner5472(db, picker.from, picker.to)]);
  return { picker, report, owner, today };
}

/** The 股東往來 lines in the order of the table: [line, label]. */
const OWNER_LINES: [OwnerLine, Message][] = [
  ["contribution", msg("股東注資（{code}）", { code: OWNER_5472.contribution })],
  ["distribution", msg("股東提領（{code}）", { code: OWNER_5472.distribution })],
  ["loan_in", msg("股東借款：借入（{code}）", { code: OWNER_5472.loan })],
  ["loan_out", msg("股東借款：還出（{code}）", { code: OWNER_5472.loan })],
  ["owner_paid", msg("股東代墊的費用")],
  ["reimbursement", msg("代墊款還款（{code}）", { code: OWNER_5472.reimbursement })],
];

export const ReportsView: FC<ReportsPage> = ({ picker, report: r, owner: o, today }) => {
  const { from, to, choice: pick, open } = picker;
  const thisYear = today.slice(0, 4);
  const is = (range: [string, string] | null) => range?.join() === `${from},${to}`;
  // The usual periods; the lists beside them reach every other one
  const usual: [string, string, boolean][] = [
    ["/reports?preset=ytd", say("今年至今"), is(presetRange("ytd", today))],
    ["/reports?preset=this_month", say("本月"), is(presetRange("this_month", today))],
    ["/reports?preset=last_month", say("上個月"), is(presetRange("last_month", today))],
    [`/reports?year=${thisYear}&month=all`, say("全年"), is([`${thisYear}-01-01`, `${thisYear}-12-31`])],
  ];
  // Only the first that matches is marked: on January 1st 今年至今 and 本月 are the same days
  const shown = usual.findIndex((u) => u[2]);
  const ownerCount = (line: OwnerLine) => o.details.filter((d) => ownerLine(d) === line).length;
  const corrected = o.details.filter(ownerCorrected).length;
  const income = r.totals.income_cents;
  const csvQs = `from=${from}&to=${to}`;
  const link = (code: string) => `/transactions?from=${from}&to=${to}&category=${code}&status=posted`;
  const Lines = ({ title, lines, sum, total }: { title: string; lines: typeof r.income; sum: string; total: number }) => (
    <>
      <tr class="group"><th colspan={3}>{title}</th></tr>
      {lines.length === 0 && <tr><td colspan={3} class="muted">{say("沒有資料")}</td></tr>}
      {lines.map((l) => <tr><td><a href={link(l.code)}>{l.code} {l.name}</a></td><td class="num muted small">{say("{n} 筆", { n: l.count })}</td><td class="num">{fmtMoney(l.cents)}</td></tr>)}
      <tr><td><strong>{sum}</strong></td><td></td><td class="num"><strong>{fmtMoney(total)}</strong></td></tr>
    </>
  );
  return (
    <>
      <PageHead title={say("報表")} sub={say("{from} – {to}", { from, to })}>
        <a class="btn ghost" href={`/reports/export.csv?${csvQs}`}>{say("匯出損益 CSV")}</a>
        <a class="btn ghost" href={`/reports/5472.csv?${csvQs}`}>{say("匯出股東往來 CSV")}</a>
      </PageHead>
      <div class="toolbar">
      <Tabs label={say("期間")} items={usual.map(([href, label], i): [string, string, boolean] => [href, label, i === shown])} />
      {/* Labels tied by id, as on the 交易 篩選 form */}
      <form class="filters period-picker" method="get">
        <div>
          <label for="period-year">{say("年份")}</label>
          <select id="period-year" name="year" data-autosubmit>
            {picker.years.map((y) => <option value={y.year} selected={y.year === pick.year}>{y.closed ? say("{year}（已關 {n} 個月）", { year: y.year, n: y.closed }) : y.year}</option>)}
          </select>
        </div>
        <div>
          <label for="period-month">{say("期間")}</label>
          <select id="period-month" name="month" data-autosubmit>
            <option value="all" selected={pick.month === "all"}>{say("全年")}</option>
            {picker.ytd && <option value="ytd" selected={pick.month === "ytd"}>{say("今年至今")}</option>}
            {picker.months.map((m) => <option value={m.value} selected={pick.month === m.value} disabled={m.disabled}>{m.locked ? say("{name}（{note}）", { name: monthName(Number(m.value)), note: msg("已關帳##括號裡") }) : monthName(Number(m.value))}</option>)}
            <option value="custom" selected={pick.month === "custom"}>{say("自訂日期…")}</option>
          </select>
        </div>
        <div class="custom-range"><label for="period-from">{say("從")}</label><input type="date" id="period-from" name="from" value={from} /></div>
        <div class="custom-range"><label for="period-to">{say("到")}</label><input type="date" id="period-to" name="to" value={to} /></div>
        <button type="submit" class="ghost">{say("看報表")}</button>
      </form>
      </div>
      {open.length === 0 ? (
        <p class="small">{rich("<span>已全部關帳</span> 這段期間的損益不會再變。之後如果用調整更正，股東往來會跟著更正。", { span: (x) => <span class="chip ok">{x}</span> })}</p>
      ) : (
        <p class="small muted">{say("這段期間有 {n} 個月還沒關帳（{months}），數字可能還會變。", { n: open.length, months: open.length > 3 ? msg("{from} 到 {to} 之間", { from: open[0], to: open[open.length - 1] }) : listOf(open) })}</p>
      )}
      {(r.needs_review > 0 || r.uncategorized.count > 0) && (
        <div class="alert"><div>{rich("這段期間還有 {n} 筆待確認、{n2} 筆待分類（{amount}，沒算進收入和費用）。數字可能還會變。<a>去處理</a>", { n: r.needs_review, n2: r.uncategorized.count, amount: fmtMoney(r.uncategorized.cents), a: (x) => <a href="/review">{x}</a> })}</div></div>
      )}
      <Tiles items={[
        { k: say("收入"), v: fmtMoney(r.totals.income_cents), s: say("{n} 筆交易", { n: r.income.reduce((n, l) => n + l.count, 0) }) },
        { k: say("費用"), v: fmtMoney(r.totals.expense_cents), s: say("{n} 筆交易", { n: r.expenses.reduce((n, l) => n + l.count, 0) }) },
        { k: say("淨利"), v: <Money cents={r.totals.net_cents} signed />, s: income > 0 ? say("淨利率 {n}%", { n: Math.round((r.totals.net_cents / income) * 100) }) : undefined },
      ]} />
      <h2>{say("損益")}</h2>
      <div class="tablewrap">
        <table>
          <thead><tr><th>{say("科目")}</th><th class="num">{say("筆數")}</th><th class="num">{say("金額")}</th></tr></thead>
          <tbody>
            <Lines title={say("收入")} lines={r.income} sum={say("收入合計")} total={r.totals.income_cents} />
            <Lines title={say("費用")} lines={r.expenses} sum={say("費用合計")} total={r.totals.expense_cents} />
            <tr><td><strong>{say("淨利")}</strong></td><td></td><td class="num"><strong><Money cents={r.totals.net_cents} signed /></strong></td></tr>
            <tr><td>{say("資本支出（不計入費用）")}</td><td></td><td class="num">{fmtMoney(r.capex_cents)}</td></tr>
            <tr><td>{say("內部轉帳淨額")}{r.transfer_cents !== 0 && <span class="chip warn">{say("不是 0：有轉帳只入帳一邊")}</span>}</td><td></td><td class="num">{fmtMoney(r.transfer_cents)}</td></tr>
          </tbody>
        </table>
      </div>

      <h2>{say("股東往來（Form 5472 用）")}</h2>
      <div class="tablewrap">
        <table>
          <thead><tr><th>{say("科目")}</th><th class="num">{say("筆數")}</th><th class="num">{say("金額")}</th></tr></thead>
          <tbody>
            {OWNER_LINES.map(([line, label]) => <tr><td>{say(label)}</td><td class="num muted small">{say("{n} 筆", { n: ownerCount(line) })}</td><td class="num">{fmtMoney(o[`${line}_cents`])}</td></tr>)}
          </tbody>
        </table>
      </div>
      <p class="small muted">{sentences(
        say("共 {n} 筆明細。", { n: o.details.length }),
        corrected > 0 && say("其中 {n} 筆用調整更正過：算在交易原本的日期，照更正後的科目。", { n: corrected }),
        say("系統只列數字，該填在表上的哪一格由會計師判斷。"),
      )}</p>
    </>
  );
};

export const reportsRoutes = pageRoutes();

reportsRoutes.get("/reports", async (c) => page(c, say("報表"), <ReportsView {...await loadReports(c.env.DB, c.req.query(), bizDate())} />));

reportsRoutes.get("/reports/export.csv", async (c) => {
  const [from, to] = reportRange(c.req.query(), bizDate());
  return csv(c, `pnl-${from}_${to}.csv`, pnlCsvRows(await buildReport(c.env.DB, from, to)));
});

reportsRoutes.get("/reports/5472.csv", async (c) => {
  const [from, to] = reportRange(c.req.query(), bizDate());
  return csv(c, `owner-5472-${from}_${to}.csv`, ownerCsvRows(await buildOwner5472(c.env.DB, from, to)));
});
