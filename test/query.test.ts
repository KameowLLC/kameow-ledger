import { beforeEach, describe, expect, it } from "vitest";
import { countNeedsReview, exportTxns, getTxnRow, listTxns, postedBetween, txnWithSurroundings, type TxnFilter } from "../src/ledger/query";
import { reviewQueue } from "../src/ledger/review";
import { correctCategory, upsertSourceTxn, type SourceTxn } from "../src/ledger/write";
import { DEFAULT_SETTINGS } from "../src/settings";
import { categorise, db, freshDb, lock, src } from "./helpers";

beforeEach(freshDb);

const add = async (over: Partial<SourceTxn>, set: Record<string, unknown> = {}) => {
  const t = await upsertSourceTxn(db(), src(over));
  for (const [k, v] of Object.entries(set)) await db().prepare(`UPDATE transactions SET ${k} = ? WHERE id = ?`).bind(v, t.id).run();
  return t.id;
};

describe("交易查詢", () => {
  it("每個篩選條件", async () => {
    const gh = await add({ date: "2026-03-10", payee_raw: "GitHub", amount_cents: -4900 });
    await categorise(gh, "6100");
    const pay = await add({ date: "2026-02-01", payee_raw: "Stripe payout", description: "PAYOUT", amount_cents: 120000, account_id: "sav" });
    await categorise(pay, "4000", { review: "auto" });
    const pend = await add({ date: "2026-03-12", payee_raw: "Pending Co", description: "HOLD", status: "pending" });
    const gone = await add({ date: "2026-03-05", payee_raw: "Void Co" }, { status: "void" });
    const pct = await add({ date: "2026-01-15", payee_raw: "100% Cotton_Shop", description: "a\\b" }, { note: "年費" });
    await db().prepare("INSERT INTO receipts (id, txn_id, r2_key, filename, content_type, size_bytes, sha256, uploaded_at, uploaded_by) VALUES ('r1', ?, 'k', 'a.pdf', 'application/pdf', 1, 'x', '2026-03-10T00:00:00Z', 'user')").bind(gh).run();

    const ids = async (q: TxnFilter) => (await listTxns(db(), q)).rows.map((r) => r.id);
    // 預設不含作廢，新的在前
    expect(await ids({})).toEqual([pend, gh, pay, pct]);
    expect(await ids({ status: "all" })).toEqual([pend, gh, gone, pay, pct]);
    expect(await ids({ status: "void" })).toEqual([gone]);
    expect(await ids({ status: "pending" })).toEqual([pend]);
    expect(await ids({ status: "nope" })).toEqual([pend, gh, pay, pct]);
    expect(await ids({ from: "2026-02-01", to: "2026-03-10" })).toEqual([gh, pay]);
    expect(await ids({ from: "garbage" })).toEqual([pend, gh, pay, pct]); // 看不懂的日期當作沒給
    expect(await ids({ category: "6100" })).toEqual([gh]);
    expect(await ids({ account: "sav" })).toEqual([pay]);
    expect(await ids({ direction: "in" })).toEqual([pay]);
    expect(await ids({ direction: "out" })).toEqual([pend, gh, pct]);
    expect(await ids({ review: "confirmed" })).toEqual([gh]);
    expect(await ids({ review: "auto" })).toEqual([pend, pay]); // 還沒入帳的交易也是 auto
    expect(await ids({ receipt: "has" })).toEqual([gh]);
    expect(await ids({ receipt: "missing" })).toEqual([pend, pay, pct]);
    // 文字搜尋：對象、描述、備註；% _ \ 是字面上的字，不是萬用字元
    expect(await ids({ q: "github" })).toEqual([gh]);
    expect(await ids({ q: "年費" })).toEqual([pct]);
    expect(await ids({ q: "100%" })).toEqual([pct]);
    expect(await ids({ q: "n_S" })).toEqual([pct]);
    expect(await ids({ q: "a\\b" })).toEqual([pct]);
    expect(await ids({ q: "%" })).toEqual([pct]);
    expect(await ids({ q: "_" })).toEqual([pct]);
    // 條件可以合在一起
    expect(await ids({ direction: "out", from: "2026-03-01", status: "posted" })).toEqual([gh]);
  });

  it("合計算的是符合條件的全部交易，只有已入帳的算進流入流出；一列帶帳戶名稱、關帳、收據數", async () => {
    const a = await add({ date: "2026-03-10", amount_cents: -4900 });
    await add({ date: "2026-03-11", amount_cents: 10000 });
    await add({ date: "2026-03-12", amount_cents: -700, status: "pending" });
    await add({ date: "2026-01-12", amount_cents: -100 });
    await lock("2026-01");
    const page = await listTxns(db(), { from: "2026-03-01" });
    expect(page.totals).toEqual({ n: 3, inflow: 10000, outflow: -4900, adjustments: 0 });
    expect(page.hasNext).toBe(false);
    expect((await listTxns(db(), { from: "2099-01-01" })).totals).toEqual({ n: 0, inflow: 0, outflow: 0, adjustments: 0 });
    const row = await getTxnRow(db(), a);
    expect(row).toMatchObject({ account_name: "Checking", locked: 0, receipts: 0 });
    expect((await listTxns(db(), { to: "2026-01-31" })).rows[0].locked).toBe(1);
    expect(await getTxnRow(db(), "nope")).toBeNull();
  });

  it("分頁：多拿一筆判斷有沒有下一頁", async () => {
    const all: string[] = [];
    for (let d = 1; d <= 5; d++) all.push(await add({ date: `2026-03-0${d}` }));
    all.reverse();
    const p1 = await listTxns(db(), {}, 1, 2);
    expect(p1.rows.map((r) => r.id)).toEqual(all.slice(0, 2));
    expect(p1.hasNext).toBe(true);
    expect(p1.totals.n).toBe(5);
    const p3 = await listTxns(db(), {}, 3, 2);
    expect(p3.rows.map((r) => r.id)).toEqual(all.slice(4));
    expect(p3.hasNext).toBe(false);
    expect((await listTxns(db(), {}, 0, 2)).rows.map((r) => r.id)).toEqual(all.slice(0, 2)); // 頁碼不對就當第一頁
  });

  it("匯出舊的在前；封存信只拿期間內已入帳的", async () => {
    const a = await add({ date: "2026-03-10" });
    const b = await add({ date: "2026-03-02" });
    await add({ date: "2026-03-05", status: "pending" });
    await add({ date: "2026-03-06" }, { status: "void" });
    const c = await add({ date: "2026-04-01" });
    expect((await exportTxns(db(), {})).map((r) => r.id)).toHaveLength(4);
    expect((await exportTxns(db(), { status: "posted" })).map((r) => r.id)).toEqual([b, a, c]);
    expect((await postedBetween(db(), "2026-03-01", "2026-03-31")).map((r) => r.id)).toEqual([b, a]);
  });

  it("an export holds all the 交易 it was asked for or is refused, never some of them", async () => {
    for (let d = 1; d <= 3; d++) await add({ date: `2026-03-0${d}` });
    expect(await exportTxns(db(), {}, 3)).toHaveLength(3);
    await expect(exportTxns(db(), {}, 2)).rejects.toThrow("一次最多匯出 2 筆");
  });

  it("待確認 in the list's filter is what the 待確認 page lists: a 處理中 交易 is not", async () => {
    const waiting = await add({ date: "2026-03-01" });
    const pending = await add({ date: "2026-03-02", status: "pending" });
    await db().prepare("UPDATE transactions SET review_status = 'needs_review' WHERE id = ?").bind(pending).run();
    expect((await listTxns(db(), { review: "needs_review" })).rows.map((r) => r.id)).toEqual([waiting]);
    expect(await countNeedsReview(db())).toBe(1);
  });

  it("待確認：只有已入帳、還沒確認的；可以排序；筆數一致", async () => {
    const a = await add({ date: "2026-03-01" });
    await categorise(a, "6200", { review: "needs_review", confidence: 0.9 });
    const b = await add({ date: "2026-03-02" });
    const d = await add({ date: "2026-03-03" });
    await categorise(d, "6200", { review: "needs_review", confidence: 0.4 });
    await categorise(await add({ date: "2026-03-04" }), "6200");
    await add({ date: "2026-03-05", status: "pending" });
    await add({ date: "2026-03-06" }, { status: "void" });
    const order = async (sort?: string) => (await reviewQueue(db(), { sort }, DEFAULT_SETTINGS)).rows.map((r) => r.id);
    expect(await order()).toEqual([d, b, a]);
    expect(await order("old")).toEqual([d, a, b]); // d is below the 信心度門檻: the AI is unsure of it
    expect(await order("low")).toEqual([d, a, b]);
    expect(await order("high")).toEqual([a, d, b]);
    expect((await reviewQueue(db(), { sort: "toString" }, DEFAULT_SETTINGS)).sort).toBe("new");
    expect((await reviewQueue(db(), { sort: "new" }, DEFAULT_SETTINGS, 2)).rows).toHaveLength(2);
    expect(await countNeedsReview(db())).toBe(3);
  });
});

describe("a 交易 and what surrounds it", () => {
  it("its account's type, related 交易 (a transfer's other side, the 交易 a 調整 corrects, its 調整, Mercury's), 收據, history and actions", async () => {
    await db().prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date) VALUES ('card', 'Card', 'bank', 'credit', 'mercury', 'A3', '2025-01-01')").run();
    const fee = await add({ external_id: "m-fee", date: "2026-01-10", payee_raw: "Example Bank Fee" });
    const refund = await add({ external_id: "m-refund", date: "2026-01-12", amount_cents: 4900, raw_json: JSON.stringify({ relatedTransactions: [{ id: "m-fee", relationKind: "refund" }, { id: "m-missing", relationKind: "x" }] }) });
    const payment = await add({ external_id: "m-pay", date: "2026-01-15", amount_cents: -20000, payee_raw: "Card payment" });
    const onCard = await add({ external_id: "m-card", date: "2026-01-15", amount_cents: 20000, account_id: "card" }, { linked_txn_id: payment });
    await categorise(fee, "6200");
    await lock("2026-01");
    await correctCategory(db(), fee, { category_code: "6210", reason: "改科目" }, { today: "2026-03-01" });
    const [rev, re] = (await db().prepare("SELECT id FROM transactions WHERE adjusts_txn_id = ? ORDER BY id").bind(fee).all<{ id: string }>()).results.map((r) => r.id);
    await db().prepare("INSERT INTO receipts (id, txn_id, r2_key, filename, content_type, size_bytes, sha256, uploaded_at, uploaded_by) VALUES ('r1', ?, 'k', 'invoice.pdf', 'application/pdf', 1, 'x', '2026-03-10T00:00:00Z', 'user')").bind(fee).run();

    const d = (await txnWithSurroundings(db(), fee))!;
    expect(d.t).toMatchObject({ id: fee, account_name: "Checking", category_code: "6200", effective_category_code: "6210", locked: 1, receipts: 1 });
    expect(d.t).not.toHaveProperty("account_kind");
    expect(d.accountType).toBe("公司銀行存款帳戶");
    expect(d.related.map((r) => r.id)).toEqual([rev, re]);
    expect(d.relatedMercury).toEqual([]);
    expect(d.receipts.map((r) => r.filename)).toEqual(["invoice.pdf"]);
    expect(d.can).toEqual({ edit: false, void: false, adjust: true, reclassify: false });
    // History newest first; `history` caps how many entries are read
    expect(d.history.length).toBeGreaterThan(1);
    expect(d.history.map((h) => h.at)).toEqual([...d.history.map((h) => h.at)].sort().reverse());
    expect((await txnWithSurroundings(db(), fee, { history: 1 }))!.history).toEqual([d.history[0]]);

    // A 調整 leads back to the 交易 it corrects; Mercury's related 交易 come with their kind, the ones not in the ledger left out
    expect((await txnWithSurroundings(db(), rev))!.related.map((r) => r.id)).toEqual([fee]);
    expect((await txnWithSurroundings(db(), refund))!.relatedMercury.map((r) => [r.id, r.kind])).toEqual([[fee, "refund"]]);
    // A transfer's other side, and the type of each side's account
    const card = (await txnWithSurroundings(db(), onCard))!;
    expect([card.accountType, card.related.map((r) => r.id)]).toEqual(["公司信用卡", [payment]]);
    expect(await txnWithSurroundings(db(), "nope")).toBeNull();
  });

  it("a 股東代墊 reads as the owner's account", async () => {
    const id = await add({ account_id: "owner_paid", payee_raw: "Example Paper Co" });
    expect((await txnWithSurroundings(db(), id))!.accountType).toBe("股東代墊（負責人用個人的錢替公司付款）");
  });
});
