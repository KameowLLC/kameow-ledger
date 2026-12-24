import { beforeEach, describe, expect, it } from "vitest";
import { openAlerts } from "../src/alerts";
import { said } from "../src/i18n";
import { pairTransfers, reconcileBalances } from "../src/ledger/reconcile";
import { getTxn, updateTxnByUser, upsertSourceTxn } from "../src/ledger/write";
import { buildOwner5472, buildReport } from "../src/reports/report";
import { createManualTxn } from "../src/ledger/write";
import { bankReports, count, db, freshDb, lock, src } from "./helpers";

beforeEach(freshDb);

async function add(over: Parameters<typeof src>[0], code: string) {
  const r = await upsertSourceTxn(db(), src(over));
  await updateTxnByUser(db(), r.id, { category_code: code });
  return r.id;
}

describe("轉帳配對", () => {
  it("不同帳戶、金額相反、5 天內：一對一配對", async () => {
    const a = await add({ account_id: "chk", amount_cents: -100000, date: "2026-03-10" }, "8000");
    const b = await add({ account_id: "sav", amount_cents: 100000, date: "2026-03-12" }, "8000");
    expect(await pairTransfers(db(), "2026-03-13")).toEqual({ paired: 1, unmatched: 0 });
    expect((await getTxn(db(), a))!.linked_txn_id).toBe(b);
    expect((await getTxn(db(), b))!.linked_txn_id).toBe(a);
  });

  it("one side arrived after its month was closed (recorded today): paired by the days the source gave", async () => {
    const a = await add({ account_id: "chk", amount_cents: -100000, date: "2026-03-30" }, "8000");
    await lock("2026-03");
    const r = await upsertSourceTxn(db(), src({ account_id: "sav", amount_cents: 100000, date: "2026-03-31" }));
    await updateTxnByUser(db(), r.id, { category_code: "8000" });
    const b = (await getTxn(db(), r.id))!;
    expect(b.txn_date).not.toBe("2026-03-31");
    expect((await pairTransfers(db(), b.txn_date)).paired).toBe(1);
    expect((await getTxn(db(), a))!.linked_txn_id).toBe(b.id);
  });

  it("a pair whose amounts no longer cancel out is unlinked, and each side looks for another", async () => {
    const t = src({ account_id: "sav", amount_cents: 100000, date: "2026-03-12" });
    const a = await add({ account_id: "chk", amount_cents: -100000, date: "2026-03-10" }, "8000");
    const { id: b } = await upsertSourceTxn(db(), t);
    await updateTxnByUser(db(), b, { category_code: "8000" });
    await pairTransfers(db(), "2026-03-13");
    await upsertSourceTxn(db(), { ...t, amount_cents: 90000 });
    expect(await pairTransfers(db(), "2026-03-20")).toEqual({ paired: 0, unmatched: 2 });
    expect([(await getTxn(db(), a))!.linked_txn_id, (await getTxn(db(), b))!.linked_txn_id]).toEqual([null, null]);
  });

  it("有多個候選時不配對", async () => {
    await add({ account_id: "chk", amount_cents: -100000, date: "2026-03-10" }, "8000");
    await add({ account_id: "sav", amount_cents: 100000, date: "2026-03-11" }, "8000");
    await add({ account_id: "sav", amount_cents: 100000, date: "2026-03-12" }, "8000");
    expect((await pairTransfers(db(), "2026-03-13")).paired).toBe(0);
    expect(await count("transactions WHERE linked_txn_id IS NOT NULL")).toBe(0);
  });

  it("同一個帳戶、超過 5 天、或不是 8000 都不配；超過 7 天沒配到記警示", async () => {
    await add({ account_id: "chk", amount_cents: -5000, date: "2026-03-01" }, "8000");
    await add({ account_id: "chk", amount_cents: 5000, date: "2026-03-02" }, "8000");
    await add({ account_id: "chk", amount_cents: -7000, date: "2026-03-01" }, "8000");
    await add({ account_id: "sav", amount_cents: 7000, date: "2026-03-08" }, "8000");
    await add({ account_id: "chk", amount_cents: -9000, date: "2026-03-01" }, "8000");
    await add({ account_id: "sav", amount_cents: 9000, date: "2026-03-01" }, "4000");
    const r = await pairTransfers(db(), "2026-03-20");
    expect(r.paired).toBe(0);
    expect(r.unmatched).toBe(5);
    expect(await count("alerts WHERE kind = 'transfer_unmatched'")).toBe(5);
  });

  it("沒配到的轉帳後來配到、或改了分類：警示自己解除，其他的留著", async () => {
    const out = await add({ account_id: "chk", amount_cents: -100000, date: "2026-03-01" }, "8000");
    const other = await add({ account_id: "chk", amount_cents: -2000, date: "2026-03-01" }, "8000");
    const wrong = await add({ account_id: "chk", amount_cents: -3000, date: "2026-03-01" }, "8000");
    await pairTransfers(db(), "2026-03-20");
    expect((await openAlerts(db(), { kinds: ["transfer_unmatched"] })).map((a) => String(a.ref)).sort()).toEqual([out, other, wrong].sort());

    await add({ account_id: "sav", amount_cents: 100000, date: "2026-03-03" }, "8000"); // 另一邊晚到
    await updateTxnByUser(db(), wrong, { category_code: "6200" }); // 其實不是內部轉帳
    expect(await pairTransfers(db(), "2026-03-21")).toEqual({ paired: 1, unmatched: 1 });
    expect((await openAlerts(db(), { kinds: ["transfer_unmatched"] })).map((a) => a.ref)).toEqual([other]);
  });
});

describe("餘額核對", () => {
  it("帳上餘額 = 期初 + 已入帳交易；pending 和 void 不算", async () => {
    await db().prepare("UPDATE money_accounts SET opening_balance_cents = 1000 WHERE id = 'chk'").run();
    await bankReports("chk", 6000);
    await bankReports("sav", 0);
    await upsertSourceTxn(db(), src({ amount_cents: 10000 }));
    await upsertSourceTxn(db(), src({ amount_cents: -5000 }));
    await upsertSourceTxn(db(), src({ amount_cents: -777, status: "pending" }));
    await upsertSourceTxn(db(), src({ amount_cents: -888, status: "void" }));
    const rows = await reconcileBalances(db(), "2026-03-15");
    expect(rows.find((r) => r.account_id === "chk")).toMatchObject({ book_cents: 6000, source_cents: 6000, result: "matched" });
    expect(await count("daily_balances WHERE date = '2026-03-15'")).toBe(2);
    expect(await count("alerts")).toBe(0);
  });

  it("不一致時記 error，並指出最後一次一致的日期；恢復一致後警示自動解除", async () => {
    for (const id of ["chk", "sav"]) await bankReports(id, 0);
    await reconcileBalances(db(), "2026-03-14");
    await upsertSourceTxn(db(), src({ amount_cents: -5000 }));
    await reconcileBalances(db(), "2026-03-15");
    const alert = await db().prepare("SELECT severity, message FROM alerts WHERE kind = 'balance_mismatch' AND resolved_at IS NULL").first<{ severity: string; message: string }>();
    expect(alert!.severity).toBe("error");
    expect(alert!.message).toContain("2026-03-14");
    await bankReports("chk", -5000);
    await reconcileBalances(db(), "2026-03-16");
    expect(await count("alerts WHERE kind = 'balance_mismatch' AND resolved_at IS NULL")).toBe(0);
  });

  it("還沒解決的警示不重複記，但差額變了會更新成最新的數字", async () => {
    await bankReports("chk", 2703);
    await reconcileBalances(db(), "2026-03-14");
    const first = await db().prepare("SELECT id, created_at, message FROM alerts WHERE kind = 'balance_mismatch' AND ref = 'chk' AND resolved_at IS NULL").first<{ id: string; created_at: string; message: string }>();
    expect(said(first!.message)).toContain("差 -$27.03");
    await bankReports("chk", 901);
    await reconcileBalances(db(), "2026-03-15");
    const { results } = await db().prepare("SELECT id, created_at, message FROM alerts WHERE kind = 'balance_mismatch' AND ref = 'chk' AND resolved_at IS NULL").all<{ id: string; created_at: string; message: string }>();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ id: first!.id, created_at: first!.created_at });
    expect(said(results[0].message)).toContain("差 -$9.01");
  });
});

describe("報表", () => {
  it("收入、費用、淨利、資本支出、待分類，用固定資料核對數字", async () => {
    await add({ amount_cents: 1250000, date: "2026-03-02" }, "4000");
    await add({ amount_cents: -50000, date: "2026-03-03" }, "4100"); // 退款抵減收入
    await add({ amount_cents: -84500, date: "2026-03-04" }, "6200");
    await add({ amount_cents: 4500, date: "2026-03-05" }, "6200"); // 廠商退款抵減費用
    await add({ amount_cents: -20000, date: "2026-03-06" }, "6210");
    await add({ amount_cents: -300000, date: "2026-03-07" }, "1500");
    await add({ amount_cents: -100000, date: "2026-03-08" }, "8000");
    await upsertSourceTxn(db(), src({ amount_cents: -1234, date: "2026-03-09" })); // 待分類
    await upsertSourceTxn(db(), src({ amount_cents: -999999, date: "2026-03-09", status: "pending" }));
    await add({ amount_cents: 777, date: "2026-04-01" }, "4000"); // 期間外
    const r = await buildReport(db(), "2026-03-01", "2026-03-31");
    expect(r.totals).toEqual({ income_cents: 1200000, expense_cents: 100000, net_cents: 1100000 });
    expect(r.expenses.map((e) => [e.code, e.cents])).toEqual([["6200", 80000], ["6210", 20000]]);
    expect(r.capex_cents).toBe(300000);
    expect(r.transfer_cents).toBe(-100000);
    expect(r.uncategorized).toEqual({ count: 1, cents: -1234 });
    expect(r.needs_review).toBe(1);
  });

  it("5472 摘要：注資、提領、借款、代墊、還款", async () => {
    await add({ amount_cents: 500000, date: "2026-01-05" }, "3000");
    await add({ amount_cents: -200000, date: "2026-02-05" }, "3100");
    await add({ amount_cents: 100000, date: "2026-02-06" }, "3200");
    await add({ amount_cents: -40000, date: "2026-02-07" }, "3200");
    await add({ amount_cents: -12900, date: "2026-03-01" }, "3300");
    await createManualTxn(db(), { account_id: "owner_paid", txn_date: "2026-02-20", amount_cents: -12900, payee: "Namecheap", category_code: "6200" });
    const o = await buildOwner5472(db(), "2026-01-01", "2026-12-31");
    expect(o).toMatchObject({ contribution_cents: 500000, distribution_cents: 200000, loan_in_cents: 100000, loan_out_cents: 40000, owner_paid_cents: 12900, reimbursement_cents: 12900 });
    expect(o.details).toHaveLength(6);
    // 代墊的費用也算進損益
    expect((await buildReport(db(), "2026-01-01", "2026-12-31")).totals.expense_cents).toBe(12900);
  });
});
