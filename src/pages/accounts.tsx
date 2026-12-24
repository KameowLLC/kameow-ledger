// The 帳戶 page: a card for every account, Mercury's, Stripe's and the 股東代墊 one, with its 帳上餘額, how many 交易 it has,
// and when it was last synced. A Stripe account's card also shows the balance Stripe reports.
import type { FC } from "hono/jsx";
import { say } from "../i18n";
import { accountTypeName, listAccounts } from "../ledger/accounts";
import { bizDate } from "../lib/util";
import { Money, PageHead } from "../views/ui";
import { page, pageRoutes } from "./page";

export interface AccountsPage {
  accounts: Awaited<ReturnType<typeof listAccounts>>;
}

export async function loadAccounts(db: D1Database): Promise<AccountsPage> {
  return { accounts: await listAccounts(db) };
}

export const AccountsView: FC<AccountsPage> = ({ accounts }) => (
  <>
    <PageHead title={say("帳戶")} sub={say("銀行、信用卡和 Treasury 帳戶由 Mercury 同步建立，Stripe 帳戶由 Stripe 同步建立；股東代墊是記你用個人的錢替公司付的費用。")} />
    <div class="acct-cards">
      {accounts.map((a) => (
        <article class="panel acct-card" style={a.active ? "" : "opacity:.5"}>
          <div class="hd"><a href={`/transactions?account=${a.id}`}>{a.name}</a><span><span class="chip">{accountTypeName(a)}</span>{!a.active && <span class="chip">{say("已停用##帳戶")}</span>}</span></div>
          <div class="v"><Money cents={a.book_cents} /></div>
          <dl class="acct-facts small">
            <div><dt>{say("來源")}</dt><dd>{a.source === "mercury" ? "Mercury" : a.source === "stripe" ? "Stripe" : say("手動")}</dd></div>
            {a.source === "stripe" && <div><dt>{say("Stripe 回報餘額")}</dt><dd>{a.source_balance_cents == null ? "—" : <Money cents={a.source_balance_cents} />}</dd></div>}
            <div><dt>{say("交易")}</dt><dd>{say("{n} 筆", { n: a.txn_count })}</dd></div>
            <div><dt>{say("期初日")}</dt><dd>{a.opening_date}</dd></div>
            <div><dt>{say("上次同步")}</dt><dd>{a.last_synced_at ? bizDate(a.last_synced_at) : "—"}</dd></div>
          </dl>
          {a.kind === "owner" && <div class="small muted">{say("餘額是負數時，表示公司欠你這麼多。")}</div>}
          <a class="small" href={`/transactions?account=${a.id}`}>{say("看這個帳戶的交易")}</a>
        </article>
      ))}
    </div>
  </>
);

export const accountsRoutes = pageRoutes();

accountsRoutes.get("/accounts", async (c) => page(c, say("帳戶"), <AccountsView {...await loadAccounts(c.env.DB)} />));
