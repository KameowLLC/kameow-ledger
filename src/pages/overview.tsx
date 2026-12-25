// The 總覽 page: the 警示, the month's four figures (cash, net cash flow, expenses, income), the cash-flow chart with
// how many months the cash lasts beside what waits for the owner (要處理的事), then this month's expenses and income by
// 會計科目, the account balances, the coming 提醒事項 and the system's state; and 立刻同步 (the background sync and its progress), which 對帳
// also offers, and a 警示's 已處理.
import type { FC } from "hono/jsx";
import { isDeadlineAlert, resolveAlertById } from "../alerts";
import type { BackupStateEnv } from "../backup/job";
import { UNCATEGORIZED } from "../category-roles";
import type { Env } from "../env";
import { monthName, rich, say } from "../i18n";
import { closeBoard } from "../ledger/periods";
import { bookBalances, type BalanceRow } from "../ledger/reconcile";
import { shownBy } from "../lib/audit";
import { bizDate, fmtMoney } from "../lib/util";
import { buildDashboard, type Dashboard } from "../reports/dashboard";
import { presetRange, reportLink } from "../reports/period";
import { buildReport, type Report } from "../reports/report";
import { loadStatus, syncSummary, type LedgerStatus } from "../status";
import { stripeAccounts } from "../sync/stripe-source";
import { activeSync, getSyncRequest, startSync, syncProgress, type SyncProgress } from "../sync-workflow";
import { Send } from "../views/send";
import { AlertLink, BalanceChip, DueChip, SyncStatus } from "../views/status";
import { Money, OpenDialog, PageHead, Tiles } from "../views/ui";
import { recentWebhookActivity } from "../webhook-delivery";
import { page, pageRoutes } from "./page";
import { NewTxnDialog, loadNewTxnDialog, type NewTxnChoices } from "./transactions";

export interface Overview {
  /** This month so far */
  from: string;
  to: string;
  today: string;
  report: Report;
  dash: Dashboard;
  /** The bank and Treasury accounts (all but the credit cards) */
  cash: BalanceRow[];
  /** The credit cards (negative is owed) */
  cards: BalanceRow[];
  /** The cash: the 帳上餘額 of all but the credit cards */
  totalCash: number;
  /** 可撐月數 = the cash ÷ the average monthly net outflow; null with a net inflow or before a whole month */
  runwayMonths: number | null;
  /** 淨利 and the expenses as whole percentages of this month's income; null without income */
  netMarginPct: number | null;
  expenseRatioPct: number | null;
  status: LedgerStatus;
  /** The months that have ended and that today's close check would close, oldest first */
  closable: string[];
  /** 即時同步 (Mercury's webhook and Stripe's): null when neither is set up; else the events of the last 7 days and when the last one came */
  webhook: { events: number; lastAt: string | null } | null;
  /** What the 新增交易 dialog offers */
  newTxn: NewTxnChoices;
  /** The background sync going on now, if any */
  sync: SyncProgress | null;
}

const pct = (n: number, of: number) => (of > 0 ? Math.round((n / of) * 100) : null);

type OverviewEnv = BackupStateEnv & Pick<Env, "MERCURY_WEBHOOK_SECRET" | "STRIPE_ACCOUNTS">;

export async function loadOverview(env: OverviewEnv, today: string, now = Date.now()): Promise<Overview> {
  const db = env.DB;
  const webhookOn = !!env.MERCURY_WEBHOOK_SECRET || stripeAccounts(env.STRIPE_ACCOUNTS).accounts.some((a) => a.webhookSecret);
  const [from, to] = presetRange("this_month", today)!;
  const [report, balances, board, status, webhook, dash, newTxn, sync] = await Promise.all([
    buildReport(db, from, to),
    bookBalances(db),
    closeBoard(db, today),
    loadStatus(env, today),
    webhookOn ? recentWebhookActivity(db, now) : null,
    buildDashboard(db, today),
    loadNewTxnDialog(db),
    activeSync(db, now),
  ]);
  const cash = balances.filter((b) => b.subtype !== "credit");
  const totalCash = cash.reduce((s, b) => s + b.book_cents, 0);
  const income = report.totals.income_cents;
  return {
    from, to, today, report, dash, cash,
    cards: balances.filter((b) => b.subtype === "credit"),
    totalCash,
    runwayMonths: dash.burn_cents ? totalCash / dash.burn_cents : null,
    netMarginPct: pct(report.totals.net_cents, income),
    expenseRatioPct: pct(report.totals.expense_cents, income),
    status,
    // The 關帳 page's own board: the 總覽 cannot tell a different story about which months can be closed
    closable: board.closable,
    webhook,
    newTxn,
    sync,
  };
}

export const OverviewView: FC<Overview> = (o) => {
  const { from, to, today, report, dash, cash, cards, totalCash, runwayMonths: runway, closable, webhook, newTxn, sync } = o;
  const { alerts, review, lastSync, backup, upcoming } = o.status;
  const balances = [...cash, ...cards];
  const cur = dash.current;
  const income = report.totals.income_cents;
  const pct = (n: number | null) => (n == null ? "—" : say("{n}%", { n }));
  const maxFlow = Math.max(1, ...dash.months.flatMap((m) => [m.cash_in_cents, m.cash_out_cents]));
  const maxIncome = Math.max(1, ...dash.months.map((m) => m.income_cents));
  const h = (n: number, max: number) => `height:${Math.max(0, (n / max) * 100).toFixed(1)}%`;
  const w = (n: number, max: number) => `width:${Math.max(0, Math.min(100, (n / max) * 100)).toFixed(1)}%`;
  const catLink = (code: string) => `/transactions?from=${from}&to=${to}&category=${code}&status=posted`;
  const monthX = <div class="chart-x">{dash.months.map((m) => <span>{monthName(Number(m.period.slice(5)))}</span>)}</div>;
  const expTop = report.expenses.slice(0, 6);
  const Acct = ({ b }: { b: (typeof balances)[number] }) => (
    <div class="acct">
      <span class="nm">
        {b.name}
        {b.result !== "matched" && <BalanceChip b={b} />}
      </span>
      <span class="num">{fmtMoney(b.book_cents)}</span>
    </div>
  );
  // What waits for the owner, each line a link to where it is done
  const todo: { href: string; t: string; s?: string }[] = [];
  if (review > 0) todo.push({ href: "/review", t: say("{n} 筆交易等你確認", { n: review }), s: say("AI 的分類要你確認才算數") });
  if (report.uncategorized.count > 0) todo.push({ href: catLink(UNCATEGORIZED), t: say("本月 {n} 筆還沒分類", { n: report.uncategorized.count }), s: say("{amount}，沒算進損益", { amount: fmtMoney(Math.abs(report.uncategorized.cents)) }) });
  if (closable.length > 0) todo.push({ href: "/periods", t: closable.length === 1 ? say("{month} 可以關帳", { month: closable[0] }) : say("{n} 個月可以關帳", { n: closable.length }), s: closable.length === 1 ? say("月份結束了，也沒有待處理的事") : say("{from} 到 {to}", { from: closable[0], to: closable[closable.length - 1] }) });
  return (
    <>
      <PageHead title={say("總覽")} sub={say("{from} – {to}（本月至今）", { from, to })}>
        <OpenDialog target="dlg-txn" ghost>{say("＋ 新增交易")}</OpenDialog>
        <Send to="/sync" replace="#sync-status"><button type="submit">{say("立刻同步")}</button></Send>
      </PageHead>
      <NewTxnDialog {...newTxn} />

      {alerts.length > 0 && (
        <div style="margin-bottom:22px">
          {alerts.map((a) => (
            <div class={`alert ${a.severity}`} id={`al-${a.id}`}>
              <div>
                {a.message}{" "}
                <AlertLink a={a} />
              </div>
              {isDeadlineAlert(a.kind) && a.ref ? (
                // A 提醒事項's 警示 is marked done on the 提醒事項 itself, or it would be back tomorrow
                <Send to={`/deadlines/${a.ref}/done`} replace={`#al-${a.id}`}><input type="hidden" name="from" value="overview" /><button class="ghost" type="submit">{say("標記完成")}</button></Send>
              ) : (
                <Send to={`/alerts/${a.id}/resolve`} replace={`#al-${a.id}`} shown={{ message: a.kept }}><button class="ghost" type="submit">{say("已處理")}</button></Send>
              )}
            </div>
          ))}
        </div>
      )}

      <Tiles items={[
        { k: say("現金合計"), v: fmtMoney(totalCash), s: say("截至 {today}", { today }) },
        { k: say("本月淨現金流"), v: <Money cents={cur.cash_in_cents - cur.cash_out_cents} signed />, s: say("流入 {in}・流出 {out}（不含內部轉帳）", { in: fmtMoney(cur.cash_in_cents), out: fmtMoney(cur.cash_out_cents) }) },
        { k: say("本月費用"), v: fmtMoney(report.totals.expense_cents), s: <>{say("淨利")} <Money cents={report.totals.net_cents} signed /></> },
        { k: say("本月收入"), v: fmtMoney(income), s: <><a href="/review">{say("{n} 筆待確認", { n: review })}</a></> },
      ]} />

      <div class="cols-main">
        <section>
          <div class="col-hd"><h2>{say("現金流入與流出")}</h2><span class="small muted">{say("近 {n} 個月", { n: dash.months.length })}</span></div>
          <div class="chart" role="img" aria-label={say("每月現金流入與流出")}>
            {dash.months.map((m) => (
              <div class="grp" title={say("{month}：流入 {in}，流出 {out}", { month: m.period, in: fmtMoney(m.cash_in_cents), out: fmtMoney(m.cash_out_cents) })}>
                <div class="bar in" style={h(m.cash_in_cents, maxFlow)}></div>
                <div class="bar" style={h(m.cash_out_cents, maxFlow)}></div>
              </div>
            ))}
          </div>
          {monthX}
          <div class="legend"><span><i class="in"></i>{say("流入")}</span><span><i></i>{say("流出")}</span></div>
          <div class="ratios">
            <div><span>{dash.burn_months > 0 ? say("月均淨流出（近 {n} 個月）", { n: dash.burn_months }) : say("月均淨流出")}</span><span>{dash.burn_cents ? fmtMoney(dash.burn_cents) : dash.burn_months ? say("淨流入") : "—"}</span></div>
            <div><span>{say("可撐月數")}</span><span>{runway == null ? "—" : say("{n} 個月", { n: runway.toFixed(1) })}</span></div>
            <div><span>{say("淨利率")}</span><span>{pct(o.netMarginPct)}</span></div>
            <div><span>{say("費用率")}</span><span>{pct(o.expenseRatioPct)}</span></div>
          </div>
        </section>

        <section class="panel todo" aria-label={say("要處理的事")}>
          <div class="col-hd"><h2>{say("要處理的事")}</h2>{todo.length > 0 && <span class="chip warn">{say("{n} 項", { n: todo.length })}</span>}</div>
          {todo.length === 0 && <div class="empty">{say("沒有要處理的事。")}</div>}
          {todo.map((x) => (
            <a class="todo-item" href={x.href}><span class="t">{x.t}</span>{x.s && <span class="small muted">{x.s}</span>}</a>
          ))}
        </section>
      </div>

      <div class="cols3">
        <section>
          <div class="col-hd"><h2>{say("費用")}</h2><a href={reportLink(from, to)} title={say("查看報表")}>↗</a></div>
          <div class="sub-k" style="margin-top:0">{say("本月・依分類")}</div>
          <div class="blist">
            {expTop.length === 0 && <div class="empty">{say("本月還沒有費用。")}</div>}
            {expTop.map((l) => (
              <a href={catLink(l.code)}>
                <div class="bl-top"><span>{l.code} {l.name}</span><span>{fmtMoney(l.cents)}</span></div>
                <div class="track"><div style={w(l.cents, expTop[0].cents)}></div></div>
              </a>
            ))}
          </div>
          {report.expenses.length > expTop.length && <div class="empty">{rich("另有 {n} 個分類，<a>看報表</a>", { n: report.expenses.length - expTop.length, a: (x) => <a href={reportLink(from, to)}>{x}</a> })}</div>}
        </section>

        <section>
          <div class="col-hd"><h2>{say("收入")}</h2><a href={reportLink(from, to)} title={say("查看報表")}>↗</a></div>
          <div class="sub-k" style="margin-top:0">{say("收入趨勢（近 {n} 個月）", { n: dash.months.length })}</div>
          <div class="chart" role="img" aria-label={say("每月收入")}>
            {dash.months.map((m) => (
              <div class="grp" title={say("{name}：{value}", { name: m.period, value: fmtMoney(m.income_cents) })}><div class="bar in" style={h(m.income_cents, maxIncome)}></div></div>
            ))}
          </div>
          {monthX}
          <div class="sub-k">{say("本月・依分類")}</div>
          <div class="blist">
            {report.income.length === 0 && <div class="empty">{say("本月還沒有收入。")}</div>}
            {report.income.map((l) => (
              <a href={catLink(l.code)}>
                <div class="bl-top"><span>{l.code} {l.name}</span><span>{fmtMoney(l.cents)}</span></div>
                <div class="track"><div style={w(l.cents, Math.max(1, ...report.income.map((x) => x.cents)))}></div></div>
              </a>
            ))}
          </div>
        </section>

        <section>
          <div class="col-hd"><h2>{say("帳戶")}</h2><a href="/reconciliation" title={say("查看對帳")}>↗</a></div>
          <div class="sub-k" style="margin-top:0">{say("依帳戶（帳上餘額，和銀行核對）")}</div>
          {balances.length === 0 && <div class="empty">{say("還沒有銀行帳戶。設定好 Mercury token 後按「立刻同步」。")}</div>}
          {cash.map((b) => <Acct b={b} />)}
          {cards.length > 0 && (
            <>
              <div class="sub-k">{say("信用卡（負數是欠款）")}</div>
              {cards.map((b) => <Acct b={b} />)}
            </>
          )}
        </section>
      </div>

      <div class="cols2">
        <section>
          <div class="col-hd"><h2>{say("近期提醒事項")}</h2><a href="/deadlines" title={say("查看提醒事項")}>↗</a></div>
          <div class="tablewrap">
            <table class="cards">
              <tbody>
                {upcoming.length === 0 && <tr><td class="muted">{rich("沒有待辦的提醒事項。<a>新增或查看</a>", { a: (x) => <a href="/deadlines">{x}</a> })}</td></tr>}
                {upcoming.map((d) => (
                  <tr><td><a href="/deadlines">{d.title}</a></td><td style="white-space:nowrap">{d.due_date}</td><td class="num"><DueChip due={d.due} /></td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
        <section>
          <div class="col-hd"><h2>{say("系統狀態")}</h2></div>
          <div class="kvl" style="margin-top:0">
            <div><span>{say("上次同步")}</span><span>{syncSummary(lastSync)}</span></div>
            <div><span>{say("即時同步（webhook）")}</span><span>{!webhook ? say("沒有啟用") : webhook.lastAt ? say("最近 7 天 {n} 個事件，最後一個在 {date}", { n: webhook.events, date: bizDate(webhook.lastAt) }) : say("已啟用，最近 7 天沒有事件")}</span></div>
            {backup.off ? (
              <div><span>{say("備份")}</span><span>{backup.off}</span></div>
            ) : (
              <div><span>{say("上次備份")}</span><span>{!backup.last ? say("還沒有成功的備份") : backup.last.key ? say("{name}（{note}）", { name: bizDate(backup.last.at), note: backup.last.key }) : bizDate(backup.last.at)}</span></div>
            )}
          </div>
          <SyncStatus p={sync} />
        </section>
      </div>
    </>
  );
};

export const overviewRoutes = pageRoutes();

overviewRoutes.get("/", async (c) =>
  page(c, say("總覽"), <OverviewView {...await loadOverview(c.env, bizDate())} />),
);

// 立刻同步 runs in the background (Cloudflare Workflows); the page only shows its progress, and it goes on when the
// page is left. While one is going, pressing again keeps it. Reading the progress writes nothing.
overviewRoutes.post("/sync", async (c) => {
  const now = Date.now();
  const { req } = await startSync(c.env, "user", now);
  return c.html(<SyncStatus p={syncProgress(req, now)} />);
});
overviewRoutes.get("/sync/:id", async (c) => {
  const r = await getSyncRequest(c.env.DB, c.req.param("id"));
  return c.html(<SyncStatus p={r && syncProgress(r, Date.now())} />);
});

overviewRoutes.post("/alerts/:id/resolve", async (c) => {
  await resolveAlertById(c.env.DB, c.req.param("id"), "user", { decidedOn: shownBy(await c.req.parseBody()) });
  return c.body("");
});
