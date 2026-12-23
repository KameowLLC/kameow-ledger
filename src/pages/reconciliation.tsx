// The 對帳 page: each bank account's 帳上餘額 against the balance the bank reports, the 對帳 警示 still open (balances
// that disagree, transfers without their other side), and 立刻同步 to fetch the bank's balances now.
import type { FC } from "hono/jsx";
import { RECON_ALERTS, openAlerts, type Alert } from "../alerts";
import { accountTypeName } from "../ledger/accounts";
import { bookBalances, type BalanceRow } from "../ledger/reconcile";
import { bizDate, fmtMoney } from "../lib/util";
import { activeSync, type SyncProgress } from "../sync-workflow";
import { AlertLink, SyncStatus } from "../views/status";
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
  const matched = balances.filter((b) => b.matched).length;
  // 帳上 minus 銀行, over the accounts the bank has reported a balance for
  const diff = balances.reduce((n, b) => (b.source_cents == null ? n : n + b.book_cents - b.source_cents), 0);
  return (
    <>
      <PageHead title="對帳" sub="每天同步後，系統把每個銀行帳戶的帳上餘額（期初餘額加上所有已入帳交易）和銀行回報的餘額比對。內部轉帳超過 7 天沒配到另一邊也會列在下面。">
        <button hx-post="/sync" hx-target="#sync-status" hx-swap="outerHTML" hx-disabled-elt="this" hx-indicator="#sync-status">立刻同步</button>
      </PageHead>
      <SyncStatus p={sync} />
      <Tiles items={[
        { k: "餘額一致的帳戶", v: `${matched} / ${balances.length}`, s: "帳上餘額和銀行一致" },
        { k: "差額合計", v: <Money cents={diff} signed />, s: "帳上 − 銀行" },
        { k: "待處理", v: `${alerts.length} 件`, s: "不一致的餘額、沒配到另一邊的轉帳" },
      ]} />
      <div class="tablewrap">
        <table class="cards">
          <thead><tr><th>帳戶</th><th class="num">帳上餘額</th><th class="num">銀行餘額</th><th class="num">差額</th><th>結果</th><th>銀行餘額時間</th></tr></thead>
          <tbody>
            {balances.length === 0 && <tr><td colspan={6} class="muted">還沒有銀行帳戶。設定好 Mercury token 後按「立刻同步」。</td></tr>}
            {balances.map((b) => (
              <tr>
                <td><a href={`/transactions?account=${b.account_id}`}>{b.name}</a><div class="small muted">{accountTypeName({ kind: "bank", subtype: b.subtype })}</div></td>
                <td class="num">{fmtMoney(b.book_cents)}</td>
                <td class="num">{b.source_cents == null ? "—" : fmtMoney(b.source_cents)}</td>
                <td class="num">{b.source_cents == null ? "—" : <Money cents={b.book_cents - b.source_cents} signed />}</td>
                <td>{b.source_cents == null ? <span class="chip">還沒有銀行餘額</span> : b.matched ? <span class="chip ok">一致</span> : <span class="chip err">不一致（最後一致：{b.last_matched ?? "無"}）</span>}</td>
                <td class="small muted">{b.source_balance_at ? bizDate(b.source_balance_at) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>待處理</h2>
      {alerts.length === 0 && <p class="muted small">沒有對帳問題。</p>}
      {alerts.map((a) => (
        <div class={`alert ${a.severity}`} id={`al-${a.id}`}>
          <div>{a.message} <AlertLink a={a} here="/reconciliation" /></div>
          <button class="ghost" hx-post={`/alerts/${a.id}/resolve`} hx-target={`#al-${a.id}`} hx-swap="outerHTML">已處理</button>
        </div>
      ))}
    </>
  );
};

export const reconciliationRoutes = pageRoutes();

reconciliationRoutes.get("/reconciliation", async (c) => page(c, "對帳", <ReconciliationView {...await loadReconciliation(c.env.DB, Date.now())} />));
