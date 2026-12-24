// A 交易 as its source changes it (upsertSourceTxn in src/ledger/write.ts): decided on the row as it was read, and
// decided again on the row as it is when something changed it meanwhile, so a sync never undoes what the owner did.
import { beforeEach, describe, expect, it } from "vitest";
import { loadContext } from "../src/classify/engine";
import { checkClose, lockPeriod, lockedPeriods, unlockPeriod } from "../src/ledger/periods";
import { getReviewRow } from "../src/ledger/review";
import { correctCategory, getTxn, sourceTxnsByExternalId, txnStateSql, updateTxnByUser, updateTxnNote, confirmTxn, upsertSourceTxn, type SourceTxn } from "../src/ledger/write";
import { auditHistory } from "../src/lib/audit";
import { buildDashboard } from "../src/reports/dashboard";
import { buildReport } from "../src/reports/report";
import { getSettings } from "../src/settings";
import { ingestMercuryTxnById, recordMercuryTxn } from "../src/sync/mercury";
import { memoryMercury } from "../src/sync/mercury-source";
import { bankReports, categorise, count, db, freshDb, lock, one, src } from "./helpers";

beforeEach(freshDb);

const effective = async (id: string) => (await one<{ effective_category_code: string }>(`SELECT ${txnStateSql("t")} FROM transactions t WHERE t.id = ?`, id))!.effective_category_code;
/** The year's expenses that are not 0, by 會計科目 */
const expenses = async () => Object.fromEntries((await buildReport(db(), "2026-01-01", "2026-12-31")).expenses.filter((x) => x.cents !== 0).map((x) => [x.code, x.cents]));

describe("a 交易 changed between the sync reading it and writing it", () => {
  /** The source's 交易, its row as the sync read it, and the sync's write of a change to it */
  async function read(over: Partial<SourceTxn> = {}) {
    const t = src({ amount_cents: -4900, payee_raw: "GITHUB", ...over });
    const { id } = await upsertSourceTxn(db(), t);
    await categorise(id, "6200", { review: "needs_review", confidence: 0.6 });
    const existing = (await sourceTxnsByExternalId(db(), t.source, [t.external_id])).get(t.external_id)!;
    return { id, sync: (change: Partial<SourceTxn>) => upsertSourceTxn(db(), { ...t, ...change }, { existing }) };
  }

  it("the owner's 確認 stays when the payee's name also changed", async () => {
    const { id, sync } = await read();
    await confirmTxn(db(), id);
    expect(await sync({ payee_raw: "GitHub, Inc." })).toMatchObject({ outcome: "updated" });
    expect(await getTxn(db(), id)).toMatchObject({ review_status: "confirmed", category_code: "6200", payee_raw: "GitHub, Inc." });
  });

  it("the owner's new 分類 and 備註 stay too, and a new amount asks for the confirmation again, on record", async () => {
    const { id, sync } = await read();
    await updateTxnByUser(db(), id, { category_code: "6210" });
    await updateTxnNote(db(), id, "三個月");
    await sync({ amount_cents: -5900 });
    expect(await getTxn(db(), id)).toMatchObject({ category_code: "6210", classified_by: "user", note: "三個月", amount_cents: -5900, review_status: "needs_review" });
    const [entry] = await auditHistory(db(), "transaction", id);
    expect([entry.actor, entry.action, JSON.parse(entry.before_json!), JSON.parse(entry.after_json!)]).toEqual([
      "system", "source_update",
      { status: "posted", amount_cents: -4900, txn_date: "2026-03-10", review_status: "confirmed" },
      { status: "posted", amount_cents: -5900, txn_date: "2026-03-10", review_status: "needs_review" },
    ]);
    expect(await count("alerts WHERE kind = 'amount_changed' AND ref = ?", id)).toBe(1);
  });

  it("another run already wrote the same change: nothing is written or reported twice", async () => {
    const { id, sync } = await read();
    expect(await sync({ amount_cents: -5900 })).toMatchObject({ outcome: "updated" });
    expect(await sync({ amount_cents: -5900 })).toMatchObject({ id, outcome: "unchanged" });
    expect(await count("audit_log WHERE entity_id = ? AND action = 'source_update'", id)).toBe(1);
  });

  it("its month was closed meanwhile: not written, and the 警示 says what the source wanted", async () => {
    const t = src({ amount_cents: -4900 });
    const { id } = await upsertSourceTxn(db(), t);
    const [existing, locked] = [(await getTxn(db(), id))!, await lockedPeriods(db())];
    await lock("2026-03");
    expect(await upsertSourceTxn(db(), { ...t, amount_cents: -5900 }, { existing, locked })).toMatchObject({ id, outcome: "blocked" });
    expect((await getTxn(db(), id))!.amount_cents).toBe(-4900);
    expect(await count("alerts WHERE kind = 'locked_change' AND ref = ?", id)).toBe(1);
  });

  it("the month a new 交易 falls in was closed meanwhile: recorded today, its own date kept", async () => {
    const locked = await lockedPeriods(db());
    await lock("2026-03");
    const { id } = await upsertSourceTxn(db(), src(), { existing: null, locked, today: "2026-04-05" });
    expect(await getTxn(db(), id)).toMatchObject({ txn_date: "2026-04-05", source_date: "2026-03-10" });
    expect(await count("alerts WHERE kind = 'late_arrival' AND ref = ?", id)).toBe(1);
  });
});

describe("the source changes the amount of a 交易 that passed on its own (自動)", () => {
  it("it goes to 待確認: what passed was the amount it had", async () => {
    const t = src({ amount_cents: -4900 });
    const { id } = await upsertSourceTxn(db(), t);
    await categorise(id, "6200", { review: "auto", confidence: 0.99 });
    await upsertSourceTxn(db(), { ...t, payee_raw: "GitHub, Inc." });
    expect((await getTxn(db(), id))!.review_status).toBe("auto");
    await upsertSourceTxn(db(), { ...t, amount_cents: -4_900_000 });
    expect(await getTxn(db(), id)).toMatchObject({ category_code: "6200", review_status: "needs_review", amount_cents: -4_900_000 });
  });
});

describe("the webhook and the sync record the same new 交易", () => {
  it("both had read that the ledger does not have it: it is recorded once, and neither fails", async () => {
    const ctx = await loadContext(db());
    const t = src();
    const [a, b] = [await recordMercuryTxn(db(), t, null, ctx), await recordMercuryTxn(db(), t, null, ctx)];
    expect([a.outcome, b.outcome, b.id]).toEqual(["inserted", "unchanged", a.id]);
    // The second brings news of its own: written as a change
    expect(await recordMercuryTxn(db(), { ...t, amount_cents: -5000 }, null, ctx)).toMatchObject({ id: a.id, outcome: "updated" });
    expect(await count("transactions WHERE external_id = ?", t.external_id)).toBe(1);
  });
});

describe("the source changes a 交易 a 調整 moved, once its month is reopened", () => {
  /** $100 filed 6200 in March, closed, moved to 6210 by a 調整 in April, then March reopened */
  async function adjusted() {
    const t = src({ amount_cents: -10000, date: "2026-03-05", payee_raw: "Example Host" });
    const { id } = await upsertSourceTxn(db(), t);
    await updateTxnByUser(db(), id, { category_code: "6200" });
    await lock("2026-03");
    await correctCategory(db(), id, { category_code: "6210", reason: "是 AI 服務" }, { today: "2026-04-02" });
    expect(await upsertSourceTxn(db(), { ...t, amount_cents: -12000 }, { today: "2026-04-03" })).toMatchObject({ outcome: "blocked" });
    await unlockPeriod(db(), "2026-03", "重新同步", "2026-04-04");
    return { id, sync: (change: Partial<SourceTxn>) => upsertSourceTxn(db(), { ...t, ...change }, { today: "2026-04-05" }) };
  }

  it("a new amount: the whole of it stays under the 分類 the 調整 gave it, and waits for the owner there", async () => {
    const { id, sync } = await adjusted();
    expect(await sync({ amount_cents: -12000 })).toMatchObject({ outcome: "updated" });
    expect(await effective(id)).toBe("6210");
    expect(await expenses()).toEqual({ "6210": 12000 });
    // Its month is open: it is booked there directly, so 待確認 shows that 分類 and it can be edited again
    expect(await getTxn(db(), id)).toMatchObject({ category_code: "6210", classified_by: "user", review_status: "needs_review", amount_cents: -12000 });
    expect(await getReviewRow(db(), id, await getSettings(db()))).toMatchObject({ category_code: "6210", effective_category_code: "6210" });
    // The 調整 is taken back by another pair dated today: 調整 rows are added, never changed, and still sum to 0
    const { results } = await db().prepare("SELECT txn_date, category_code, amount_cents, updated_by FROM transactions WHERE adjusts_txn_id = ? ORDER BY txn_date, amount_cents").bind(id).all();
    expect(results).toEqual([
      { txn_date: "2026-04-02", category_code: "6210", amount_cents: -10000, updated_by: "user" },
      { txn_date: "2026-04-02", category_code: "6200", amount_cents: 10000, updated_by: "user" },
      { txn_date: "2026-04-05", category_code: "6200", amount_cents: -10000, updated_by: "system" },
      { txn_date: "2026-04-05", category_code: "6210", amount_cents: 10000, updated_by: "system" },
    ]);
    const [entry] = await auditHistory(db(), "transaction", id);
    expect(JSON.parse(entry.before_json!)).toMatchObject({ amount_cents: -10000, category_code: "6200" });
    expect(JSON.parse(entry.after_json!)).toMatchObject({ amount_cents: -12000, category_code: "6210" });
    expect((await one<{ message: string }>("SELECT message FROM alerts WHERE kind = 'amount_changed' AND ref = ?", id))!.message).toContain("6210");
    // No cash moved in April
    expect((await buildDashboard(db(), "2026-04-20")).current).toMatchObject({ cash_in_cents: 0, cash_out_cents: 0 });
  });

  it("then the month closes again, and a later 調整 starts from there", async () => {
    const { id, sync } = await adjusted();
    await sync({ amount_cents: -12000 });
    await confirmTxn(db(), id);
    await bankReports("chk", -12000);
    await bankReports("sav", 0);
    expect((await checkClose(db(), "2026-03", "2026-04-06")).problems).toEqual([]);
    await lockPeriod(db(), "2026-03", "2026-04-06");
    await correctCategory(db(), id, { category_code: "6050", reason: "是會計師" }, { today: "2026-04-07" });
    expect([await effective(id), await expenses()]).toEqual(["6050", { "6050": 12000 }]);
  });

  it("the source cancelled it: nothing of it is left in the P&L", async () => {
    const { id, sync } = await adjusted();
    expect(await sync({ status: "void" })).toMatchObject({ outcome: "updated" });
    expect((await getTxn(db(), id))!.status).toBe("void");
    expect(await expenses()).toEqual({});
  });

  it("an amount of $0: it is under the 分類 the 調整 gave it, and can be confirmed there", async () => {
    const { id, sync } = await adjusted();
    await sync({ amount_cents: 0 });
    expect(await effective(id)).toBe("6210");
    await confirmTxn(db(), id);
    expect(await getTxn(db(), id)).toMatchObject({ category_code: "6210", review_status: "confirmed", amount_cents: 0 });
  });

  it("what the closed month kept out is in: its 警示 ends by itself, on record", async () => {
    const { id, sync } = await adjusted();
    const open = () => count("alerts WHERE kind = 'locked_change' AND ref = ? AND resolved_at IS NULL", id);
    expect(await open()).toBe(1);
    await sync({ amount_cents: -12000 });
    expect(await open()).toBe(0);
    expect(await count("audit_log WHERE entity = 'alert' AND action = 'resolve' AND actor = 'system'")).toBe(1);
  });

  it("a change that is not about money leaves the 調整 as it is", async () => {
    const { id, sync } = await adjusted();
    await sync({ payee_raw: "Example Host, Inc." });
    expect([await effective(id), await count("transactions WHERE adjusts_txn_id = ?", id)]).toEqual(["6210", 2]);
    expect((await getTxn(db(), id))!.payee_raw).toBe("Example Host, Inc.");
  });
});

describe("the Mercury webhook says what became of the 交易", () => {
  it("one the closed month kept out is blocked, not ingested", async () => {
    await db().prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date) VALUES ('mercury_M1', 'Example Checking', 'bank', 'deposit', 'mercury', 'M1', '2025-01-01')").run();
    const at = (amount: number) =>
      memoryMercury({ accounts: [], txns: [{ id: "m1", accountId: "M1", amount, status: "sent", kind: "debitCardTransaction", createdAt: "2026-03-10T18:00:00Z", postedAt: "2026-03-11T18:00:00Z", counterpartyName: "Example Host" }] });
    expect(await ingestMercuryTxnById(db(), at(-49), "m1")).toBe("ingested");
    expect(await ingestMercuryTxnById(db(), at(-49), "m1")).toBe("unchanged");
    await lock("2026-03");
    expect(await ingestMercuryTxnById(db(), at(-59), "m1")).toBe("blocked");
  });
});
