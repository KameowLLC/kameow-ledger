// The 對帳 page: each bank account's 帳上餘額 against the balance the bank reports, the 對帳 警示 still open (balances
// that disagree, transfers without their other side), and 立刻同步 to fetch the bank's balances now.
import type { FC } from "hono/jsx";
import { RECON_ALERTS, openAlerts, type Alert } from "../alerts";
import { say } from "../i18n";
import { accountTypeName } from "../ledger/accounts";
import { bookBalances, compared, type BalanceRow } from "../ledger/reconcile";
import { bizDate, fmtMoney } from "../lib/util";
import { activeSync, type SyncProgress } from "../sync-workflow";
import { Send } from "../views/send";
import { AlertLink, BalanceChip, SyncStatus } from "../views/status";
import { Money, PageHead, Tiles } from "../views/ui";
import { page, pageRoutes } from "./page";

export interface ReconciliationPage {
  balances: BalanceRow[];
  alerts: Alert[];
  /** The background sync going on now, if any */
  sync: SyncProgress | null;
}

export async function loadReconciliation(db: D1Database, now: number): Promise<ReconciliationPage> {
  const [balances, alerts, sync] = await Promise.all([bookBalances(db), openAlerts(db, { kinds: RECON_ALERTS, limit: 50 }), activeSync(db, now)]);
  return { balances, alerts, sync };
}

export const ReconciliationView: FC<ReconciliationPage> = ({ balances, alerts, sync }) => {
  const matched = balances.filter((b) => b.result === "matched").length;
  /** 帳上 minus 銀行; null while the two cannot be compared */
  const difference = (b: BalanceRow) => (compared(b) ? b.book_cents - b.source_cents! : null);
  const diff = balances.reduce((n, b) => n + (difference(b) ?? 0), 0);
  return (
    <>
      <PageHead title={say("對帳")} sub={say("每天同步後，系統把每個銀行帳戶的帳上餘額（期初餘額加上所有已入帳交易）和銀行回報的餘額比對。內部轉帳超過 7 天沒配到另一邊也會列在下面。")}>
        <Send to="/sync" replace="#sync-status"><button type="submit">{say("立刻同步")}</button></Send>
      </PageHead>
      <SyncStatus p={sync} />
      <Tiles items={[
        { k: say("餘額一致的帳戶"), v: `${matched} / ${balances.length}`, s: say("帳上餘額和銀行一致") },
        { k: say("差額合計"), v: <Money cents={diff} signed />, s: say("帳上 − 銀行") },
        { k: say("待處理"), v: say("{n} 件", { n: alerts.length }), s: say("不一致的餘額、沒配到另一邊的轉帳") },
      ]} />
      <div class="tablewrap">
        <table class="cards">
          <thead><tr><th>{say("帳戶##一個")}</th><th class="num">{say("帳上餘額")}</th><th class="num">{say("銀行餘額")}</th><th class="num">{say("差額")}</th><th>{say("結果")}</th><th>{say("銀行餘額日期")}</th></tr></thead>
          <tbody>
            {balances.length === 0 && <tr><td colspan={6} class="muted">{say("還沒有銀行帳戶。設定好 Mercury token 後按「立刻同步」。")}</td></tr>}
            {balances.map((b) => (
              <tr>
                <td><a href={`/transactions?account=${b.account_id}`}>{b.name}</a><div class="small muted">{accountTypeName({ kind: "bank", subtype: b.subtype })}</div></td>
                <td class="num" data-col={say("帳上餘額")}>{fmtMoney(b.book_cents)}</td>
                <td class="num" data-col={say("銀行餘額")}>{b.source_cents == null ? "—" : fmtMoney(b.source_cents)}</td>
                <td class="num" data-col={say("差額")}>{difference(b) == null ? "—" : <Money cents={difference(b)!} signed />}</td>
                <td><BalanceChip b={b} /></td>
                <td class="small muted" data-col={say("銀行餘額日期")}>{b.source_balance_at ? bizDate(b.source_balance_at) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>{say("待處理")}</h2>
      {alerts.length === 0 && <p class="muted small">{say("沒有對帳問題。")}</p>}
      {alerts.map((a) => (
        <div class={`alert ${a.severity}`} id={`al-${a.id}`}>
          <div>{a.message} <AlertLink a={a} here="/reconciliation" /></div>
          <Send to={`/alerts/${a.id}/resolve`} replace={`#al-${a.id}`} shown={{ message: a.kept }}><button class="ghost" type="submit">{say("已處理")}</button></Send>
        </div>
      ))}
    </>
  );
};

export const reconciliationRoutes = pageRoutes();

reconciliationRoutes.get("/reconciliation", async (c) => page(c, say("對帳"), <ReconciliationView {...await loadReconciliation(c.env.DB, Date.now())} />));
