// The 交易 page: every 交易, filtered (a month, dates, 會計科目, account, direction, status, 收據, a keyword) and paged,
// with how many each tab holds, the totals of what the filter finds, changing a row's 分類 in place, the CSV export and the 新增交易 dialog.
import type { FC } from "hono/jsx";
import { FORM_DEFAULT } from "../category-roles";
import { dots, listOf, msg, say } from "../i18n";
import { acceptsManualTxns, listAccounts } from "../ledger/accounts";
import { countTxns, exportTxns, getTxnRow, listTxns, type TxnFilter } from "../ledger/query";
import { TXN_FIELDS as F, createManualTxn, manualTxnFromForm, updateTxnByUser } from "../ledger/write";
import { STATUS_LABEL } from "../labels";
import { shownBy } from "../lib/audit";
import { getCategories, type Category } from "../categories";
import { str } from "../lib/form";
import { bizDate, fmtMoney } from "../lib/util";
import { txnCsvRows } from "../reports/csv";
import { monthRange } from "../reports/period";
import { CategorySelect, Dialog, Field, OpenDialog, PageHead, Tabs, TxnRow } from "../views/ui";
import { csv, page, pageRoutes, sentQuery } from "./page";

type Account = Awaited<ReturnType<typeof listAccounts>>[number];

/** What the 新增交易 dialog offers: the active 會計科目 and the accounts that take a manual 交易 (股東代墊). */
export interface NewTxnChoices {
  cats: Category[];
  accounts: Account[];
}

export async function loadNewTxnDialog(db: D1Database): Promise<NewTxnChoices> {
  const [cats, accounts] = await Promise.all([getCategories(db, true), listAccounts(db).then((all) => all.filter(acceptsManualTxns))]);
  return { cats, accounts };
}

/** The 新增交易 dialog (here and on 總覽). It only records in an account like 股東代墊. */
export const NewTxnDialog: FC<NewTxnChoices & { open?: boolean }> = ({ cats, accounts, open = false }) => (
  <Dialog id="dlg-txn" title={say("新增交易")} action="/transactions" open={open}>
    <p class="small muted" style="margin-top:0">{say("用來記股東代墊（你用個人的錢替公司付的費用）。銀行帳戶的交易由同步寫入，不在這裡新增。")}</p>
    <Field label={say(F.account_id.label)} id="txn-new-account_id"><select id="txn-new-account_id" name="account_id">{accounts.map((a) => <option value={a.id}>{a.name}</option>)}</select></Field>
    <Field label={say(F.txn_date.label)} id="txn-new-txn_date"><input id="txn-new-txn_date" type="date" name="txn_date" value={bizDate()} required /></Field>
    <div class="row">
      <Field label={say("{label}（美元）", { label: F.amount.label })} id="txn-new-amount"><input id="txn-new-amount" type="text" name="amount" inputmode="decimal" placeholder="49.00" required /></Field>
      <Field label={say("方向")} id="txn-new-direction"><select id="txn-new-direction" name="direction"><option value="out">{say("支出")}</option><option value="in">{say("收入／退款")}</option></select></Field>
    </div>
    <Field label={say(F.payee.label)} id="txn-new-payee"><input id="txn-new-payee" type="text" name="payee" {...F.payee.input} /></Field>
    <Field label={say(F.description.label)} id="txn-new-description"><input id="txn-new-description" type="text" name="description" {...F.description.input} /></Field>
    <Field label={say(F.category_code.label)} id="txn-new-category_code"><CategorySelect id="txn-new-category_code" cats={cats.filter((k) => k.kind === "expense" || k.kind === "asset")} value={FORM_DEFAULT} /></Field>
    <Field label={say(F.note.label)} id="txn-new-note"><input id="txn-new-note" type="text" name="note" {...F.note.input} /></Field>
  </Dialog>
);

export type TransactionsPage = {
  /** The query the page was asked for, without `new` (it only opens the dialog, and stays out of the paging and filter links) */
  q: Record<string, string>;
  page: number;
  cats: Category[];
  /** Every account, by name, for the filter */
  accounts: Account[];
  /** How many 交易 each tab holds, whatever else the page is filtered by */
  tabs: Record<Tab, number>;
} & Awaited<ReturnType<typeof listTxns>> & { newTxn: NewTxnChoices };

/** The filter each tab is: 待確認, the payments without a 收據, and 全部, which any other list is. */
const TAB_FILTERS = { review: { review: "needs_review" }, noReceipt: { receipt: "missing", direction: "out" }, all: {} } satisfies Record<string, TxnFilter>;
type Tab = keyof typeof TAB_FILTERS;
const TABS = Object.keys(TAB_FILTERS) as Tab[];
/** The tab a query's list is on: the first whose whole filter is in it. The rest of the query narrows it (篩選). */
const tabOf = (q: Record<string, string>): Tab => TABS.find((tab) => Object.entries(TAB_FILTERS[tab]).every(([k, v]) => q[k] === v)) ?? "all";

/** `?month=YYYY-MM` is that month's `from` and `to`; a month that is not one is dropped. */
export function withMonth(q: Record<string, string>): Record<string, string> {
  const { month, ...rest } = q;
  const range = month ? monthRange(month) : null;
  return range ? { ...rest, from: range[0], to: range[1] } : rest;
}

export async function loadTransactions(db: D1Database, q: Record<string, string>, pageNo: number): Promise<TransactionsPage> {
  const [cats, accounts, txns, newTxn, all, review, noReceipt] = await Promise.all([
    getCategories(db),
    listAccounts(db).then((all) => all.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))),
    listTxns(db, q, pageNo),
    loadNewTxnDialog(db),
    countTxns(db, TAB_FILTERS.all),
    countTxns(db, TAB_FILTERS.review),
    countTxns(db, TAB_FILTERS.noReceipt),
  ]);
  return { q, page: pageNo, cats, accounts, tabs: { all, review, noReceipt }, ...txns, newTxn };
}

/** openNew: open the 新增交易 dialog on load. */
export const TransactionsView: FC<TransactionsPage & { openNew: boolean }> = ({ q, page: pageNo, cats, accounts, tabs, rows, hasNext, totals, newTxn, openNew }) => {
  const qs = (over: Record<string, string>) => new URLSearchParams({ ...q, ...over }).toString();
  const tab = tabOf(q);
  // The conditions the tab is do not count as 篩選
  const filtered = ["from", "to", "category", "account", "direction", "review", "status", "receipt", "q"].filter((k) => q[k] && !(k in TAB_FILTERS[tab])).length;
  const tabLink = (key: Tab, label: string): [string, string, boolean] => {
    const query = new URLSearchParams(TAB_FILTERS[key]).toString();
    return [query ? `/transactions?${query}` : "/transactions", `${label} ${tabs[key]}`, key === tab];
  };
  // The month the dates are, when they are exactly one
  const month = q.from && q.to && monthRange(q.from.slice(0, 7))?.join() === `${q.from},${q.to}` ? q.from.slice(0, 7) : "";
  return (
    <>
      <PageHead title={say("交易")} sub={dots(
        say("共 {n} 筆", { n: totals.n }),
        say("已入帳{amounts}", { amounts: listOf([
          msg("流入 {amount}", { amount: fmtMoney(totals.inflow) }),
          msg("流出 {amount}", { amount: fmtMoney(-totals.outflow) }),
          ...(totals.adjustments ? [msg("調整 {amount}", { amount: fmtMoney(totals.adjustments) })] : []),
          msg("淨額 {amount}", { amount: fmtMoney(totals.inflow + totals.outflow + totals.adjustments) }),
        ]) }),
      )}>
        <a class="btn ghost" href={`/transactions/export.csv?${qs({})}`}>{say("匯出 CSV")}</a>
        <OpenDialog target="dlg-txn">{say("＋ 新增交易")}</OpenDialog>
      </PageHead>
      <NewTxnDialog {...newTxn} open={openNew} />
      <Tabs label={say("交易的範圍")} items={[tabLink("all", say("全部")), tabLink("review", say("待確認##狀態")), tabLink("noReceipt", say("沒有收據"))]} />
      <div class="toolbar">
        {/* One month in one step: the same as that month's 從 and 到 in 篩選 */}
        <form method="get" class="month-pick">
          {Object.entries(q).filter(([k, v]) => v && !["from", "to", "page"].includes(k)).map(([k, v]) => <input type="hidden" name={k} value={v} />)}
          <input type="month" name="month" value={month} aria-label={say("月份")} data-autosubmit />
        </form>
        <details class="pop" open={filtered > 0}>
          <summary class="btn ghost">{filtered > 0 ? say("篩選（{n}）", { n: filtered }) : say("篩選")}</summary>
          {/* Labels tied by id, not wrapping their control as Field does: a wrapped select's option text would become
              part of its label's text, and the row keeps its layout. */}
          <form class="filters" method="get">
            <div><label for="filter-from">{say("從")}</label><input type="date" id="filter-from" name="from" value={q.from ?? ""} /></div>
            <div><label for="filter-to">{say("到")}</label><input type="date" id="filter-to" name="to" value={q.to ?? ""} /></div>
            <div><label for="filter-category">{say("分類")}</label>
              <select id="filter-category" name="category"><option value="">{say("全部")}</option>{cats.map((k) => <option value={k.code} selected={q.category === k.code}>{k.code} {k.name}</option>)}</select>
            </div>
            <div><label for="filter-account">{say("帳戶##一個")}</label>
              <select id="filter-account" name="account"><option value="">{say("全部")}</option>{accounts.map((a) => <option value={a.id} selected={q.account === a.id}>{a.name}</option>)}</select>
            </div>
            <div><label for="filter-direction">{say("方向")}</label>
              <select id="filter-direction" name="direction"><option value="">{say("全部")}</option><option value="in" selected={q.direction === "in"}>{say("流入")}</option><option value="out" selected={q.direction === "out"}>{say("流出")}</option></select>
            </div>
            <div><label for="filter-review">{say("確認狀態")}</label>
              <select id="filter-review" name="review"><option value="">{say("全部")}</option><option value="needs_review" selected={q.review === "needs_review"}>{say("待確認##狀態")}</option><option value="auto" selected={q.review === "auto"}>{say("自動")}</option><option value="confirmed" selected={q.review === "confirmed"}>{say("已確認")}</option></select>
            </div>
            <div><label for="filter-status">{say("交易狀態")}</label>
              <select id="filter-status" name="status"><option value="">{say("不含作廢")}</option>{Object.entries(STATUS_LABEL).map(([v, name]) => <option value={v} selected={q.status === v}>{say(name)}</option>)}<option value="all" selected={q.status === "all"}>{say("全部")}</option></select>
            </div>
            <div><label for="filter-receipt">{say("收據")}</label>
              <select id="filter-receipt" name="receipt"><option value="">{say("全部")}</option><option value="missing" selected={q.receipt === "missing"}>{say("沒有收據")}</option><option value="has" selected={q.receipt === "has"}>{say("有收據")}</option></select>
            </div>
            <div><label for="filter-q">{say("關鍵字")}</label><input type="text" id="filter-q" name="q" size={36} value={q.q ?? ""} placeholder={say("對象、描述、備註")} /></div>
            <button type="submit">{say("套用")}</button>
            {filtered > 0 && <a class="btn ghost" href="/transactions">{say("清除")}</a>}
          </form>
        </details>
        <form method="get" class="row" style="gap:6px">
          {Object.entries(q).filter(([k, v]) => v && k !== "q" && k !== "page").map(([k, v]) => <input type="hidden" name={k} value={v} />)}
          <input type="text" name="q" size={43} value={q.q ?? ""} placeholder={say("搜尋對象、描述、備註")} aria-label={say("搜尋")} />
        </form>
      </div>
      <div class="tablewrap">
        <table class="cards">
          <thead><tr><th>{say("日期")}</th><th>{say("對象")}</th><th>{say("分類")}</th><th>{say("狀態")}</th><th class="num">{say("金額")}</th></tr></thead>
          <tbody>
            {rows.length === 0 && <tr><td colspan={5} class="muted">{say("沒有符合的交易。")}</td></tr>}
            {rows.map((t) => <TxnRow t={t} cats={cats} />)}
          </tbody>
        </table>
      </div>
      <div class="pager">
        {pageNo > 1 && <a href={`?${qs({ page: String(pageNo - 1) })}`}>{say("← 上一頁")}</a>}
        <span class="muted small">{!hasNext && pageNo === 1 ? say("第 1 頁，共 1 頁") : say("第 {n} 頁", { n: pageNo })}</span>
        {hasNext && <a href={`?${qs({ page: String(pageNo + 1) })}`}>{say("下一頁 →")}</a>}
      </div>
    </>
  );
};

export const transactionsRoutes = pageRoutes();

transactionsRoutes.get("/transactions", async (c) => {
  const { new: open, ...asked } = sentQuery(c.req.query());
  const openNew = open === "1";
  const q = withMonth(asked);
  const pageNo = Math.max(1, Number(q.page) || 1);
  return page(c, say("交易"), <TransactionsView {...await loadTransactions(c.env.DB, q, pageNo)} openNew={openNew} />);
});

transactionsRoutes.get("/transactions/export.csv", async (c) => {
  return csv(c, `transactions-${bizDate()}.csv`, txnCsvRows(await exportTxns(c.env.DB, withMonth(sentQuery(c.req.query())))));
});

// The old address: now the 交易 page with the 新增交易 dialog open
transactionsRoutes.get("/transactions/new", (c) => c.redirect("/transactions?new=1", 302));

transactionsRoutes.post("/transactions", async (c) => {
  const txn = await createManualTxn(c.env.DB, manualTxnFromForm(await c.req.parseBody()));
  return c.redirect(`/transactions/${txn.id}`, 303);
});

// A row's 分類 list: answers the row as it is after the change
transactionsRoutes.post("/transactions/:id/category", async (c) => {
  const b = await c.req.parseBody();
  await updateTxnByUser(c.env.DB, c.req.param("id"), { category_code: str(b.category_code) || undefined }, { decidedOn: shownBy(b) });
  const [row, cats] = await Promise.all([getTxnRow(c.env.DB, c.req.param("id")), getCategories(c.env.DB)]);
  return c.html(<TxnRow t={row!} cats={cats} />);
});
