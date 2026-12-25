import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { addCustomDeadline } from "../src/deadlines";
import { correctCategory, upsertSourceTxn } from "../src/ledger/write";

import { deadlineView, loadDeadlinesPage } from "../src/pages/deadlines";
import { loadOverview } from "../src/pages/overview";
import { loadTxnDetail } from "../src/pages/txn-detail";
import { STRIPE, envWith, mercuryWebhook } from "./env";
import { bankReports, categorise, db, freshDb, html, lock, setSetting, src } from "./helpers";

beforeEach(freshDb);

const TODAY = "2026-03-20";
const setCat = (id: string, code: string) => categorise(id, code);

describe("總覽", () => {
  it("本月損益、現金合計（不含信用卡）、可撐月數、淨利率和費用率", async () => {
    await db().prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date) VALUES ('card', 'Card', 'bank', 'credit', 'mercury', 'A3', '2025-01-01')").run();
    await db().prepare("UPDATE money_accounts SET opening_balance_cents = 1000000 WHERE id = 'chk'").run();
    // 前三個完整月份每月淨流出 $2,000
    for (const m of ["2025-12", "2026-01", "2026-02"]) await setCat((await upsertSourceTxn(db(), src({ date: `${m}-10`, amount_cents: -200000 }))).id, "6200");
    await setCat((await upsertSourceTxn(db(), src({ date: "2026-03-05", amount_cents: 400000 }))).id, "4000");
    await setCat((await upsertSourceTxn(db(), src({ date: "2026-03-06", amount_cents: -100000 }))).id, "6200");
    await setCat((await upsertSourceTxn(db(), src({ date: "2026-03-07", amount_cents: -5000, account_id: "card" }))).id, "6200");

    const o = await loadOverview(env, TODAY);
    expect([o.from, o.to]).toEqual(["2026-03-01", TODAY]);
    expect(o.cash.map((b) => b.account_id)).toEqual(["chk", "sav"]);
    expect(o.cards.map((b) => b.account_id)).toEqual(["card"]);
    expect(o.totalCash).toBe(1000000 - 600000 + 400000 - 100000);
    expect(o.dash.burn_cents).toBe(200000);
    expect(o.runwayMonths).toBe(3.5);
    expect(o.netMarginPct).toBe(74); // (4000 − 1050) ÷ 4000
    expect(o.expenseRatioPct).toBe(26);
    expect(o.webhook).toBeNull();
  });

  it("沒有收入時沒有比率；淨流入時沒有可撐月數；webhook 有啟用時列最近 7 天的事件", async () => {
    await upsertSourceTxn(db(), src({ date: "2026-02-10", amount_cents: 5000 }));
    const now = Date.parse("2026-03-20T12:00:00Z");
    await db().prepare("INSERT INTO webhook_events (id, received_at, event_type, outcome) VALUES ('e1', '2026-03-19T00:00:00Z', 'transaction.created', 'ok'), ('e2', '2026-03-01T00:00:00Z', 'transaction.created', 'ok'), ('v', '2026-03-20T00:00:00Z', 'verify', 'ok')").run();
    const o = await loadOverview(envWith(mercuryWebhook), TODAY, now);
    expect([o.netMarginPct, o.expenseRatioPct, o.runwayMonths]).toEqual([null, null, null]);
    expect(o.webhook).toEqual({ events: 1, lastAt: "2026-03-19T00:00:00Z" });
  });

  it("即時同步 is on when Mercury or a Stripe account has its signing secret", async () => {
    const stripe = (webhookSecret?: string) => envWith({ STRIPE_ACCOUNTS: JSON.stringify([STRIPE, { name: "Example Shop", key: "rk_test_shop", webhookSecret }]) });
    expect((await loadOverview(stripe(), TODAY)).webhook).toBeNull();
    expect((await loadOverview(stripe("whsec_example"), TODAY)).webhook).toEqual({ events: 0, lastAt: null });
  });

  it("要處理的事 lists the months the close board says can be closed", async () => {
    await setCat((await upsertSourceTxn(db(), src({ date: "2026-01-10" }))).id, "6200");
    await setCat((await upsertSourceTxn(db(), src({ date: "2026-02-10" }))).id, "6200");
    await upsertSourceTxn(db(), src({ date: "2026-03-10" })); // this month: not ended
    expect((await loadOverview(env, TODAY)).closable).toEqual([]); // no bank balance yet
    await bankReports("chk", -4900 * 3);
    await bankReports("sav", 0);
    expect((await loadOverview(env, TODAY)).closable).toEqual(["2026-01", "2026-02"]);
    await lock("2026-01");
    expect((await loadOverview(env, TODAY)).closable).toEqual(["2026-02"]);
  });
});

describe("交易明細", () => {
  // What surrounds the 交易 (related 交易, account type, 收據, history, actions) is test/query.test.ts's
  // txnWithSurroundings; this is what the page adds to it
  it("the page's own 分類 and the one its 調整 moved it to, and the 調整 form starting from that one; no such 交易 is null", async () => {
    const fee = await upsertSourceTxn(db(), src({ external_id: "m-fee", date: "2026-01-10" }));
    await setCat(fee.id, "6200");
    await lock("2026-01");
    await correctCategory(db(), fee.id, { category_code: "6210", reason: "改科目" }, { today: "2026-03-01" });

    const d = (await loadTxnDetail(db(), fee.id))!;
    expect(d.cat?.code).toBe("6200");
    expect(d.adjustedTo).toEqual({ code: "6210", name: "AI 服務" });
    // The page shows the 交易's own 分類, labelled with the one its 調整 moved it to, and the next 調整 starts from that one
    const page = await html(`/transactions/${fee.id}`);
    expect(page).toContain("<dt>分類</dt><dd>6200 軟體與雲端服務<span class=\"muted\">（已調整為 6210 AI 服務）</span></dd>");
    const adjustSelect = page.slice(page.indexOf('<select id="txn-adjust-category_code"')).split("</select>")[0];
    expect(adjustSelect).toContain('<option value="6210" selected');
    const list = await html("/transactions");
    expect(list.slice(list.indexOf(`id="t-${fee.id}"`)).split("</tr>")[0]).toContain("（已調整為 6210）");
    expect(await loadTxnDetail(db(), "nope")).toBeNull();
  });

  it("來源 is a name, not the code it is stored as", async () => {
    const { id } = await upsertSourceTxn(db(), src());
    expect(await html(`/transactions/${id}`)).toContain("<dt>來源</dt><dd>Mercury<");
    await db().prepare("UPDATE transactions SET source = 'manual', external_id = NULL WHERE id = ?").bind(id).run();
    expect(await html(`/transactions/${id}`)).toContain("<dt>來源</dt><dd>手動</dd>");
  });
});

describe("提醒事項頁", () => {
  it("分頁籤：依類別篩選，件數算全部；訂閱不是類別", async () => {
    await setSetting(db(), "formation_date", "");
    await addCustomDeadline(db(), { title: "網域", due_date: "2026-04-01", note: null, repeat_months: 0, category: "renewal" }, TODAY);
    await addCustomDeadline(db(), { title: "其他事", due_date: "2026-05-01", note: null, repeat_months: 0, category: "other" }, TODAY);

    const all = await loadDeadlinesPage(db(), TODAY, deadlineView(undefined));
    expect(all.open.map((d) => d.title)).toEqual(["網域", "其他事"]);
    expect(all.counts).toEqual({ all: 2, renewal: 1, tax: 0, other: 1 });
    const renewal = await loadDeadlinesPage(db(), TODAY, deadlineView("renewal"));
    expect(renewal.open.map((d) => d.title)).toEqual(["網域"]);
    expect(renewal.counts.all).toBe(2);
    expect(deadlineView("subscription")).toEqual({ kind: "subscription" });
    expect(deadlineView("nope")).toEqual({ kind: "all" });
    expect(env).toBeTruthy();
  });
});
