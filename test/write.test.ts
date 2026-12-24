import { beforeEach, describe, expect, it } from "vitest";
import { assertOpen, checkClose, checkUnclosedPeriods, closeBoard, listPeriods, lockedPeriods, lockPeriod, unclosedPeriods, unlockPeriod } from "../src/ledger/periods";
import { reconcileBalances } from "../src/ledger/reconcile";
import { conditionHolds } from "../src/alerts";
import { MAX_MANUAL_CENTS, TXN_FIELDS, confirmTxn, correctCategory, createManualTxn, getTxn, manualTxnProblems, updateTxnByUser, updateTxnNote, upsertSourceTxn, voidManualTxn, type Txn } from "../src/ledger/write";
import { auditHistory } from "../src/lib/audit";
import { buildReport } from "../src/reports/report";
import { bankReports, categorise, count, db, freshDb, lock, one, post, racing, src } from "./helpers";

beforeEach(freshDb);

describe("來源交易寫入", () => {
  it("同一筆來源交易寫兩次只有一列", async () => {
    const t = src();
    const a = await upsertSourceTxn(db(), t);
    const b = await upsertSourceTxn(db(), t);
    expect(a.outcome).toBe("inserted");
    expect(a.becamePosted).toBe(true);
    expect(b.outcome).toBe("unchanged");
    expect(b.id).toBe(a.id);
    expect(await count("transactions")).toBe(1);
  });

  it("pending 變 posted 時改用入帳日，並回報第一次入帳", async () => {
    const t = src({ status: "pending", date: "2026-03-10" });
    const a = await upsertSourceTxn(db(), t);
    expect(a.becamePosted).toBe(false);
    expect((await getTxn(db(), a.id))!.review_status).toBe("auto");
    const b = await upsertSourceTxn(db(), { ...t, status: "posted", date: "2026-03-12" });
    expect(b.outcome).toBe("updated");
    expect(b.becamePosted).toBe(true);
    const row = (await getTxn(db(), a.id))!;
    expect(row.status).toBe("posted");
    expect(row.txn_date).toBe("2026-03-12");
    expect(row.review_status).toBe("needs_review");
  });

  it("被取消的交易變成 void", async () => {
    const t = src({ status: "pending" });
    const a = await upsertSourceTxn(db(), t);
    await upsertSourceTxn(db(), { ...t, status: "void" });
    expect((await getTxn(db(), a.id))!.status).toBe("void");
  });

  it("你確認過的分類和備註不被來源覆寫；金額變了就改回待確認", async () => {
    const t = src();
    const a = await upsertSourceTxn(db(), t);
    await updateTxnByUser(db(), a.id, { category_code: "6200", note: "年費" });
    await upsertSourceTxn(db(), { ...t, description: "GITHUB.COM 2" });
    let row = (await getTxn(db(), a.id))!;
    expect([row.category_code, row.note, row.review_status]).toEqual(["6200", "年費", "confirmed"]);
    await upsertSourceTxn(db(), { ...t, amount_cents: -5900 });
    row = (await getTxn(db(), a.id))!;
    expect([row.category_code, row.amount_cents, row.review_status]).toEqual(["6200", -5900, "needs_review"]);
    expect(await count("alerts WHERE kind = 'amount_changed'")).toBe(1);
    expect(await count("audit_log WHERE action = 'source_update'")).toBe(1);
  });
});

describe("關帳", () => {
  it("來源想改已關帳的交易：不寫入，只記警示（而且不重複記）", async () => {
    const t = src();
    const a = await upsertSourceTxn(db(), t);
    await lock("2026-03");
    const r = await upsertSourceTxn(db(), { ...t, amount_cents: -1 });
    await upsertSourceTxn(db(), { ...t, amount_cents: -1 });
    expect(r.outcome).toBe("blocked");
    expect((await getTxn(db(), a.id))!.amount_cents).toBe(-4900);
    expect(await count("alerts WHERE kind = 'locked_change' AND severity = 'error'")).toBe(1);
  });

  it("晚到的交易落在已關帳月份：記到今天，保留原始日期，不會丟掉", async () => {
    await lock("2026-03");
    const r = await upsertSourceTxn(db(), src({ date: "2026-03-31" }), { today: "2026-04-03" });
    const row = (await getTxn(db(), r.id))!;
    expect(r.outcome).toBe("inserted");
    expect([row.txn_date, row.source_date, row.status]).toEqual(["2026-04-03", "2026-03-31", "posted"]);
    expect(await count("alerts WHERE kind = 'late_arrival'")).toBe(1);
  });

  it("pending 在已關帳月份入帳時也改記今天", async () => {
    const t = src({ status: "pending", date: "2026-03-30" });
    const a = await upsertSourceTxn(db(), t);
    await lock("2026-03");
    await upsertSourceTxn(db(), { ...t, status: "posted", date: "2026-03-31" }, { today: "2026-04-02" });
    expect((await getTxn(db(), a.id))!.txn_date).toBe("2026-04-02");
  });

  it("資料庫 trigger 是第二道防線：直接改、新增、移入、刪除都被擋", async () => {
    const a = await upsertSourceTxn(db(), src());
    const other = await upsertSourceTxn(db(), src({ date: "2026-04-05" }));
    await lock("2026-03");
    await expect(db().prepare("UPDATE transactions SET category_code = '6200' WHERE id = ?").bind(a.id).run()).rejects.toThrow(/period locked/);
    await expect(db().prepare("UPDATE transactions SET amount_cents = 1 WHERE id = ?").bind(a.id).run()).rejects.toThrow(/period locked/);
    await expect(db().prepare("UPDATE transactions SET txn_date = '2026-03-01' WHERE id = ?").bind(other.id).run()).rejects.toThrow(/period locked/);
    await expect(
      db().prepare("INSERT INTO transactions (id, account_id, source, txn_date, source_date, amount_cents, status, review_status, created_at, updated_at, updated_by) VALUES ('x', 'chk', 'manual', '2026-03-05', '2026-03-05', 1, 'posted', 'auto', '', '', 'user')").run(),
    ).rejects.toThrow(/period locked/);
    await expect(db().prepare("DELETE FROM transactions WHERE id = ?").bind(other.id).run()).rejects.toThrow(/never deleted/);
    // 備註不是會計欄位，關帳後還能改
    await updateTxnByUser(db(), a.id, { note: "補充說明" });
    expect((await getTxn(db(), a.id))!.note).toBe("補充說明");
  });

  it("when the month is closed, then a 交易 cannot be confirmed: not by the write, the route or a direct UPDATE (ADR 0003)", async () => {
    const a = await upsertSourceTxn(db(), src({ date: "2026-02-10" }));
    await categorise(a.id, "6200", { review: "auto" });
    await lock("2026-02");
    await expect(confirmTxn(db(), a.id)).rejects.toMatchObject({ status: 409, message: "2026-02 已關帳，不能確認" });
    expect((await post(`/transactions/${a.id}/confirm`, { category_code: "" })).status).toBe(409);
    await expect(db().prepare("UPDATE transactions SET review_status = 'confirmed' WHERE id = ?").bind(a.id).run()).rejects.toThrow(/period locked/);
    expect((await getTxn(db(), a.id))!.review_status).toBe("auto");
    expect(await count("audit_log WHERE entity_id = ? AND action = 'confirm'", a.id)).toBe(0);
    // A 交易 confirmed before the month closed stays as it is; confirming it again changes nothing
    const b = await upsertSourceTxn(db(), src({ date: "2026-03-10" }));
    await categorise(b.id, "6200");
    await lock("2026-03");
    expect((await confirmTxn(db(), b.id)).review_status).toBe("confirmed");
  });

  it("a confirmed 交易 is never re-filed to 待分類 by a change that confirms it", async () => {
    const a = await upsertSourceTxn(db(), src({ date: "2026-03-10" }));
    await categorise(a.id, "6200");
    expect((await getTxn(db(), a.id))!.review_status).toBe("confirmed");
    const before = await count("audit_log WHERE entity_id = ?", a.id);
    await expect(correctCategory(db(), a.id, { category_code: "9999" })).rejects.toThrow(/還沒選分類/);
    expect((await getTxn(db(), a.id))!).toMatchObject({ category_code: "6200", review_status: "confirmed" });
    expect(await count("audit_log WHERE entity_id = ?", a.id)).toBe(before);
  });

  it("a 交易 that is not 已入帳 cannot be confirmed: the write states the rule the 提案 card reads", async () => {
    const p = await upsertSourceTxn(db(), src({ status: "pending" }));
    // Filed already (as a sync may file it), so only its status stands in the way
    await db().prepare("UPDATE transactions SET category_code = '6200', review_status = 'auto' WHERE id = ?").bind(p.id).run();
    await expect(confirmTxn(db(), p.id)).rejects.toMatchObject({ message: "只有已入帳的交易可以確認" });
    expect((await getTxn(db(), p.id))!.review_status).toBe("auto");
  });

  it("已關帳的交易不能改分類；調整會記一對合計為 0 的交易，餘額不變", async () => {
    const a = await upsertSourceTxn(db(), src({ amount_cents: -4900 }));
    await updateTxnByUser(db(), a.id, { category_code: "6200" });
    await lock("2026-03");
    await expect(updateTxnByUser(db(), a.id, { category_code: "6210" })).rejects.toMatchObject({ status: 409 });
    await expect(correctCategory(db(), a.id, { category_code: "6210", reason: "" }, { today: "2026-04-08" })).rejects.toThrow(/原因/);
    expect((await correctCategory(db(), a.id, { category_code: "6210", reason: "其實是 AI 服務" }, { today: "2026-04-08" })).via).toBe("adjust");
    // The reversal (the positive one here) and the rebook
    const [r1, r2] = (await db().prepare("SELECT * FROM transactions WHERE adjusts_txn_id = ? ORDER BY amount_cents DESC").bind(a.id).all<Txn>()).results;
    expect([r1.amount_cents, r1.category_code, r1.txn_date, r1.adjusts_txn_id]).toEqual([4900, "6200", "2026-04-08", a.id]);
    expect([r2.amount_cents, r2.category_code, r2.account_id]).toEqual([-4900, "6210", "chk"]);
    expect((await getTxn(db(), a.id))!.category_code).toBe("6200");
    const bal = await one<{ s: number }>("SELECT SUM(amount_cents) AS s FROM transactions WHERE account_id = 'chk' AND status = 'posted'");
    expect(bal!.s).toBe(-4900);
  });

  it("月份還沒關帳時不需要調整", async () => {
    const a = await upsertSourceTxn(db(), src());
    expect((await correctCategory(db(), a.id, { category_code: "6210", reason: "x" })).via).toBe("edit");
    expect(await count("transactions WHERE adjusts_txn_id = ?", a.id)).toBe(0);
  });

  it("關帳前檢查：有待確認的交易或銀行還沒回報餘額就不能關", async () => {
    const a = await upsertSourceTxn(db(), src({ date: "2026-02-10" }));
    let r = await lockPeriod(db(), "2026-02", "2026-03-05");
    expect(r.ok).toBe(false);
    expect(r.problems.join()).toMatch(/1 筆待確認/);
    expect(r.problems.join()).toMatch(/Checking 還沒有銀行餘額/);
    expect({ ...(await checkClose(db(), "2026-02", "2026-03-05")), justLocked: false }).toEqual(r); // the check and the close give one answer
    await updateTxnByUser(db(), a.id, { category_code: "6200" });
    await bankReports("chk", -4900);
    await bankReports("sav", 0);
    await conditionHolds(db(), "period_unclosed", "2026-02", "2026-02 還沒關帳");
    r = await lockPeriod(db(), "2026-02", "2026-03-05");
    expect(r).toMatchObject({ ok: true, justLocked: true });
    expect(await count("period_locks")).toBe(1);
    expect(await count("alerts WHERE kind = 'period_unclosed' AND resolved_at IS NULL")).toBe(0); // 關帳時一併解除
    expect(await lockPeriod(db(), "2026-02", "2026-03-05")).toMatchObject({ ok: true, justLocked: false }); // 已經關了：不重複關、不重寄封存信
    expect(await lockedPeriods(db())).toEqual(new Set(["2026-02"]));
    await expect(assertOpen(db(), "2026-02-28", "不能修改")).rejects.toThrow("2026-02 已關帳，不能修改");
    await assertOpen(db(), "2026-03-01", "不能修改");
    await expect(unlockPeriod(db(), "2026-02", " ", "2026-03-20")).rejects.toThrow(/原因/);
    await unlockPeriod(db(), "2026-02", "會計師要求更正", "2026-03-20");
    expect(await count("period_locks")).toBe(0);
    expect(await count("audit_log WHERE action = 'unlock'")).toBe(1);
  });

  it("該關卻沒關的月份：過了下個月 15 號才提醒，關帳後消失", async () => {
    await upsertSourceTxn(db(), src({ date: "2026-03-10" }));
    expect(await checkUnclosedPeriods(db(), "2026-04-14")).toBe(0);
    expect(await count("alerts WHERE kind = 'period_unclosed' AND resolved_at IS NULL")).toBe(0);
    expect(await checkUnclosedPeriods(db(), "2026-04-15")).toBe(1);
    expect(await count("alerts WHERE kind = 'period_unclosed' AND ref = '2026-03' AND resolved_at IS NULL")).toBe(1);
    await lock("2026-03");
    expect(await checkUnclosedPeriods(db(), "2026-04-16")).toBe(0);
    expect(await count("alerts WHERE kind = 'period_unclosed' AND resolved_at IS NULL")).toBe(0);
  });

  it("沒關帳的月份：有已入帳交易、還沒關帳；關帳頁列出它們和已關帳的月份", async () => {
    await upsertSourceTxn(db(), src({ date: "2025-12-20" }));
    await upsertSourceTxn(db(), src({ date: "2026-01-05" }));
    await upsertSourceTxn(db(), src({ date: "2026-02-10" }));
    await upsertSourceTxn(db(), src({ date: "2026-03-10", status: "pending" })); // 還沒入帳，不算
    await lock("2026-01");
    await lock("2026-04"); // 關了但沒有交易，關帳頁照樣列出
    expect(await unclosedPeriods(db())).toEqual(["2025-12", "2026-02"]);
    expect(await unclosedPeriods(db(), { from: "2026-01", to: "2026-12" })).toEqual(["2026-02"]);
    expect(await unclosedPeriods(db(), { to: "2026-01" })).toEqual(["2025-12"]);
    expect((await listPeriods(db())).map((p) => [p.period, p.n, !!p.locked_at])).toEqual([
      ["2026-04", 0, true],
      ["2026-02", 1, false],
      ["2026-01", 1, true],
      ["2025-12", 1, false],
    ]);
  });

  it("解除關帳：該關卻沒關的警示馬上回來，照給的那一天判斷", async () => {
    await upsertSourceTxn(db(), src({ date: "2026-03-10" }));
    const unclosed = () => count("alerts WHERE kind = 'period_unclosed' AND ref = '2026-03' AND resolved_at IS NULL");
    await lock("2026-03");
    await unlockPeriod(db(), "2026-03", "會計師要求更正", "2026-04-10"); // 下個月 15 號以前，還不用提醒
    expect(await unclosed()).toBe(0);
    await lock("2026-03");
    await unlockPeriod(db(), "2026-03", "會計師要求更正", "2026-04-20");
    expect(await unclosed()).toBe(1);
  });

  it("關帳比的是現在的帳上餘額：最後一次餘額核對之後才記進來的交易，要等銀行回報的餘額跟上才能關", async () => {
    const a = await upsertSourceTxn(db(), src({ date: "2026-02-10", amount_cents: -4900 }));
    await updateTxnByUser(db(), a.id, { category_code: "6200" });
    await bankReports("chk", -4900);
    await bankReports("sav", 0);
    await reconcileBalances(db(), "2026-03-04"); // that day's 餘額核對 agrees
    await upsertSourceTxn(db(), src({ date: "2026-03-04", amount_cents: -1000 })); // the webhook records it later; the bank balance is still the old one
    const r = await lockPeriod(db(), "2026-02", "2026-03-05");
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual([expect.stringMatching(/^Checking 的帳上餘額和銀行不一致：帳上 -\$59\.00，銀行 -\$49\.00/)]);
    await bankReports("chk", -5900); // the next sync brings a bank balance that agrees
    expect(await lockPeriod(db(), "2026-02", "2026-03-05")).toMatchObject({ ok: true, justLocked: true });
  });

  it("a balance the bank reported before the month was over says nothing of its last days: the month waits for the next sync", async () => {
    await bankReports("chk", 0, "2026-04-01T05:59:00Z"); // 31 March, 23:59 in Wyoming
    await bankReports("sav", 0, "2026-04-01T06:00:00Z");
    const problem = "Checking 的銀行餘額是 2026-03-31 的，這個月結束後還沒同步過";
    expect(await checkClose(db(), "2026-03", "2026-04-02")).toEqual({ ok: false, month: [problem], accounts: [], problems: [problem] });
    expect((await checkClose(db(), "2026-02", "2026-04-02")).ok).toBe(true);
    expect((await lockPeriod(db(), "2026-03", "2026-04-02")).justLocked).toBe(false);
    await bankReports("chk", 0, "2026-04-02T12:00:00Z");
    expect((await lockPeriod(db(), "2026-03", "2026-04-02")).justLocked).toBe(true);
  });

  it("two 關帳 at once close the month once, and both are told it is closed", async () => {
    await bankReports("chk", 0);
    await bankReports("sav", 0);
    const both = await Promise.all([lockPeriod(db(), "2026-02", "2026-03-05"), lockPeriod(db(), "2026-02", "2026-03-05")]);
    expect(both.map((r) => r.ok)).toEqual([true, true]);
    expect(both.filter((r) => r.justLocked)).toHaveLength(1);
    expect(await count("audit_log WHERE action = 'lock'")).toBe(1);
  });

  it("a 交易 that arrives while the month is being closed leaves it open, with the reason", async () => {
    await bankReports("chk", 0);
    await bankReports("sav", 0);
    const r = await lockPeriod(racing({ batch: true }, () => upsertSourceTxn(db(), src({ date: "2026-02-10" }))), "2026-02", "2026-03-05");
    expect(r).toMatchObject({ ok: false, justLocked: false });
    expect(r.problems.join()).toContain("1 筆待確認");
    expect(await count("period_locks")).toBe(0);
    expect(await count("audit_log WHERE action = 'lock'")).toBe(0);
  });

  it("月份要在給的那一天已經結束才能關帳", async () => {
    await bankReports("chk", 0);
    await bankReports("sav", 0);
    expect(await lockPeriod(db(), "2026-03", "2026-03-31")).toEqual({ ok: false, problems: ["這個月還沒結束"], month: ["這個月還沒結束"], accounts: [], justLocked: false });
    expect(await lockPeriod(db(), "2026-03", "2026-04-01")).toMatchObject({ ok: true, justLocked: true });
  });

  it("關帳前檢查 tells the month's own problems from the accounts' (the same for every month); problems lists every one, the month's first", async () => {
    await upsertSourceTxn(db(), src({ date: "2026-02-10" })); // 待分類 and 待確認 at once; no bank balance yet
    expect(await checkClose(db(), "2026-02", "2026-02-20")).toEqual({
      ok: false,
      month: ["還有 1 筆待確認的交易", "還有 1 筆待分類的交易", "這個月還沒結束"],
      accounts: ["Checking 還沒有銀行餘額", "Savings 還沒有銀行餘額"],
      problems: ["還有 1 筆待確認的交易", "還有 1 筆待分類的交易", "這個月還沒結束", "Checking 還沒有銀行餘額", "Savings 還沒有銀行餘額"],
    });
    expect(await checkClose(db(), "2026-01", "2026-02-20")).toEqual({
      ok: false,
      month: [],
      accounts: ["Checking 還沒有銀行餘額", "Savings 還沒有銀行餘額"],
      problems: ["Checking 還沒有銀行餘額", "Savings 還沒有銀行餘額"],
    });
    expect(await checkClose(db(), "2025-13", "2026-02-20")).toEqual({ ok: false, month: ["月份格式不對"], accounts: [], problems: ["月份格式不對"] });
  });

  it("停用的帳戶和股東代墊不算在餘額核對裡；待分類和待確認分開列", async () => {
    await upsertSourceTxn(db(), src({ date: "2026-02-10" })); // 待分類 and 待確認 at once
    await db().prepare("UPDATE money_accounts SET active = 0 WHERE id = 'sav'").run();
    await bankReports("chk", -4900);
    expect((await checkClose(db(), "2026-02", "2026-03-05")).problems).toEqual(["還有 1 筆待確認的交易", "還有 1 筆待分類的交易"]);
    expect((await listPeriods(db())).find((p) => p.period === "2026-02")).toMatchObject({ n: 1, open: 1 });
  });
});

describe("the close board: every month's state and check for a day, the accounts' problems once", () => {
  async function months() {
    await lock("2026-01");
    await categorise((await upsertSourceTxn(db(), src({ date: "2026-02-10" }))).id, "6200");
    await upsertSourceTxn(db(), src({ date: "2026-03-10" })); // 待確認 and 待分類
    await categorise((await upsertSourceTxn(db(), src({ date: "2026-04-02" }))).id, "6200");
  }
  const TODAY = "2026-04-10";
  const states = (b: Awaited<ReturnType<typeof closeBoard>>) => b.months.map((m) => [m.period, m.state]);

  it("an account problem stops every month alike: listed once, no month closable", async () => {
    await months();
    const b = await closeBoard(db(), TODAY);
    expect(b.accounts).toEqual(["Checking 還沒有銀行餘額", "Savings 還沒有銀行餘額"]);
    expect(states(b)).toEqual([["2026-04", "in_progress"], ["2026-03", "unclosed"], ["2026-02", "unclosed"], ["2026-01", "closed"]]);
    expect(b.closable).toEqual([]);
    // Each month not closed carries the very answer checkClose gives for it; a closed one none
    for (const m of b.months) expect(m.check).toEqual(m.locked_at ? null : await checkClose(db(), m.period, TODAY));
    expect(b.months.find((m) => m.period === "2026-03")).toMatchObject({ n: 1, open: 1 });
  });

  it("once the accounts agree, the ended months with nothing open are closable, oldest first", async () => {
    await months();
    await categorise((await upsertSourceTxn(db(), src({ date: "2025-12-10" }))).id, "6200");
    await bankReports("chk", -4900 * 4);
    await bankReports("sav", 0);
    const b = await closeBoard(db(), TODAY);
    expect(b.accounts).toEqual([]);
    expect(states(b)).toEqual([["2026-04", "in_progress"], ["2026-03", "unclosed"], ["2026-02", "closable"], ["2026-01", "closed"], ["2025-12", "closable"]]);
    expect(b.closable).toEqual(["2025-12", "2026-02"]);
    expect(b.months.find((m) => m.period === "2026-03")!.check!.month).toEqual(["還有 1 筆待確認的交易", "還有 1 筆待分類的交易"]);
  });

  it("with no month to close, no account problem is listed, though the bank has reported no balance", async () => {
    expect(await closeBoard(db(), TODAY)).toEqual({ accounts: [], months: [], closable: [] });
    await lock("2026-01");
    expect((await closeBoard(db(), TODAY)).accounts).toEqual([]);
  });
});

describe("a 調整 corrects the 交易's 分類 as it stands after its earlier 調整", () => {
  /** The year's expenses by 會計科目, leaving out those that net to 0. */
  const pl = async () =>
    Object.fromEntries((await buildReport(db(), "2000-01-01", "2099-12-31")).expenses.filter((x) => x.cents !== 0).map((x) => [x.code, x.cents]));
  const closedAt6200 = async () => {
    const t = await upsertSourceTxn(db(), src({ date: "2026-02-10", amount_cents: -4900 }));
    await categorise(t.id, "6200");
    await lock("2026-02");
    return t.id;
  };
  const adjust = (id: string, code: string) => correctCategory(db(), id, { category_code: code, reason: "記錯了" }, { today: "2026-03-05" });
  const adjustments = (id: string) => count("transactions WHERE adjusts_txn_id = ?", id);

  it("when the same 調整 is made twice, then the second is refused as unchanged and the P&L holds the first", async () => {
    const id = await closedAt6200();
    expect((await adjust(id, "6210")).via).toBe("adjust");
    await expect(adjust(id, "6210")).rejects.toThrow("和目前的分類 6210 相同");
    expect(await adjustments(id)).toBe(2);
    expect(await pl()).toEqual({ "6210": 4900 });
  });

  it("when a 調整 goes to a third 會計科目, then it reverses the latest one and only the new one is in the P&L; back to the first too", async () => {
    const id = await closedAt6200();
    await adjust(id, "6210");
    await adjust(id, "6990");
    expect(await pl()).toEqual({ "6990": 4900 });
    // The second pair reverses 6210, where the 交易 stood, not its own 6200
    expect(await count("transactions WHERE adjusts_txn_id = ? AND category_code = '6210' AND amount_cents = 4900", id)).toBe(1);
    await expect(adjust(id, "6990")).rejects.toThrow("和目前的分類 6990 相同");
    await adjust(id, "6200");
    expect(await pl()).toEqual({ "6200": 4900 });
    expect(await adjustments(id)).toBe(6);
    // The closed month's 交易 itself never changes
    expect(await getTxn(db(), id)).toMatchObject({ category_code: "6200", review_status: "confirmed" });
  });

  it("when a 交易 was adjusted, then its 調整 are fixed and it is corrected only by another 調整, also after its month is reopened", async () => {
    const id = await closedAt6200();
    await adjust(id, "6210");
    const pair = (await db().prepare("SELECT id FROM transactions WHERE adjusts_txn_id = ?").bind(id).all<{ id: string }>()).results.map((r) => r.id);
    for (const a of pair) {
      await expect(updateTxnByUser(db(), a, { category_code: "6990" })).rejects.toThrow("調整分錄不能修改");
      await expect(voidManualTxn(db(), a)).rejects.toThrow("調整分錄不能作廢");
      await expect(correctCategory(db(), a, { category_code: "6990", reason: "x" }, { today: "2026-03-05" })).rejects.toThrow("調整分錄不能修改");
    }
    await unlockPeriod(db(), "2026-02", "補一筆收據", "2026-03-05");
    // An edit would leave the 調整 reversing a 分類 the 交易 no longer has
    await expect(updateTxnByUser(db(), id, { category_code: "6990" })).rejects.toThrow("已經用調整改成 6210");
    expect((await adjust(id, "6990")).via).toBe("adjust");
    expect(await pl()).toEqual({ "6990": 4900 });
  });

  it("when two 調整 of one 交易 race (a form sent twice), then the later one records nothing", async () => {
    const id = await closedAt6200();
    // The other 調整 is recorded after this one read the 交易 and before it writes
    const racing = new Proxy(db(), {
      get(target, key) {
        if (key === "batch") return async (stmts: D1PreparedStatement[]) => (await adjust(id, "6210"), target.batch(stmts));
        const v: unknown = Reflect.get(target, key);
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    await expect(correctCategory(racing, id, { category_code: "6210", reason: "記錯了" }, { today: "2026-03-05" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("剛剛已經調整過了") });
    expect(await adjustments(id)).toBe(2);
    expect(await pl()).toEqual({ "6210": 4900 });
    // The database refuses a 調整 that does not follow the 交易 as it stands, whoever writes it
    const stale = db()
      .prepare("INSERT INTO transactions (id, account_id, source, txn_date, source_date, amount_cents, category_code, status, review_status, adjusts_txn_id, created_at, updated_at, updated_by) VALUES ('x1', 'chk', 'manual', '2026-03-05', '2026-03-05', 4900, '6200', 'posted', 'confirmed', ?, 'n', 'n', 'user')")
      .bind(id);
    await expect(stale.run()).rejects.toThrow(/adjusted meanwhile/);
  });

  it("a $0 交易 in a closed month is not adjusted: it does not move the P&L", async () => {
    const t = await upsertSourceTxn(db(), src({ date: "2026-02-10", amount_cents: 0 }));
    await categorise(t.id, "6200");
    await lock("2026-02");
    await expect(adjust(t.id, "6210")).rejects.toThrow("金額是 0");
    expect(await adjustments(t.id)).toBe(0);
  });
});

describe("手動交易", () => {
  const input = { account_id: "owner_paid", txn_date: "2026-03-05", amount_cents: -2000, payee: "Namecheap", category_code: "6200" };

  it("只能記在手動帳戶，銀行帳戶不行", async () => {
    await expect(createManualTxn(db(), { ...input, account_id: "chk" })).rejects.toThrow(/不能手動新增/);
    const t = await createManualTxn(db(), input);
    expect([t.status, t.review_status, t.source, t.classified_by]).toEqual(["posted", "confirmed", "manual", "user"]);
  });

  it("不能新增到已關帳的月份；可以作廢；銀行交易不能作廢", async () => {
    const t = await createManualTxn(db(), input);
    await voidManualTxn(db(), t.id);
    expect((await getTxn(db(), t.id))!.status).toBe("void");
    const bank = await upsertSourceTxn(db(), src());
    await expect(voidManualTxn(db(), bank.id)).rejects.toThrow(/手動新增/);
    await lock("2026-03");
    await expect(createManualTxn(db(), input)).rejects.toMatchObject({ status: 409 });
  });

  it("待分類的交易不能確認", async () => {
    const a = await upsertSourceTxn(db(), src());
    await expect(confirmTxn(db(), a.id)).rejects.toThrow(/還沒選分類/);
  });

  it.each([
    ["recordable", {}],
    ["a bank account", { account_id: "chk" }],
    ["no such account", { account_id: "nope" }],
    ["a zero amount", { amount_cents: 0 }],
    ["the largest amount", { amount_cents: -MAX_MANUAL_CENTS }],
    ["an amount over the largest", { amount_cents: -MAX_MANUAL_CENTS - 1 }],
    ["a future date", { txn_date: "2026-03-21" }],
    ["a day that does not exist", { txn_date: "2025-13-01" }],
    ["a closed month", { txn_date: "2026-02-10" }],
    ["an inactive 會計科目", { category_code: "6065" }],
    ["no such 會計科目", { category_code: "1234" }],
    // A 股東代墊 is what the owner bought: an expense or an asset, never 股東往來, income or 待分類
    ["an equity 會計科目", { category_code: "3100" }],
    ["an income 會計科目", { category_code: "4000" }],
    ["待分類", { category_code: "9999" }],
    ["an asset 會計科目", { category_code: "1500" }],
    ["a bank account in a closed month", { txn_date: "2026-02-10", account_id: "chk" }],
  ])("the preflight and the write agree on a 手動交易: %s", async (_name, over) => {
    await lock("2026-02");
    const t = { ...input, ...over };
    const problems = await manualTxnProblems(db(), t, "2026-03-20");
    if (!problems.length) {
      expect((await createManualTxn(db(), t, "2026-03-20")).id).toBeTruthy();
      return;
    }
    await expect(createManualTxn(db(), t, "2026-03-20")).rejects.toMatchObject({ message: problems.map((p) => p.message).join("；"), status: problems[0].status });
    expect(await count("transactions")).toBe(0);
  });

  it("a day that does not exist and an amount over the largest are refused in words, each with its one reason", async () => {
    const why = async (over: object) => (await manualTxnProblems(db(), { ...input, ...over }, "2026-03-20")).map((e) => e.message);
    expect(await why({ txn_date: "2025-13-01" })).toEqual(["沒有 2025-13-01 這一天"]);
    // After every day of the calendar, so it would read as a future date too
    expect(await why({ txn_date: "2026-03-32" })).toEqual(["沒有 2026-03-32 這一天"]);
    for (const cents of [MAX_MANUAL_CENTS + 1, -MAX_MANUAL_CENTS - 1]) expect(await why({ amount_cents: cents })).toEqual(["金額太大，一筆最多 $1,000,000,000.00"]);
    for (const cents of [MAX_MANUAL_CENTS, -MAX_MANUAL_CENTS]) expect(await why({ amount_cents: cents })).toEqual([]);
  });

  it("a 股東代墊 is booked only to an expense or asset 會計科目", async () => {
    for (const code of ["3100", "4000", "8000", "9999"]) {
      expect((await manualTxnProblems(db(), { ...input, category_code: code }, "2026-03-20")).map((e) => e.message), code).toEqual([expect.stringContaining("不是費用或資產分類")]);
    }
    for (const code of ["1500", "6200"]) expect(await manualTxnProblems(db(), { ...input, category_code: code }, "2026-03-20"), code).toEqual([]);
  });

  it("when the owner files a transaction under 待分類, then it stays 待確認; any other 會計科目 confirms it", async () => {
    const a = await upsertSourceTxn(db(), src());
    await updateTxnByUser(db(), a.id, { category_code: "6200" });
    expect((await getTxn(db(), a.id))!.review_status).toBe("confirmed");
    await updateTxnByUser(db(), a.id, { category_code: "9999" });
    expect((await getTxn(db(), a.id))!.review_status).toBe("needs_review");
    await expect(confirmTxn(db(), a.id)).rejects.toThrow(/還沒選分類/);
  });
});

describe("a 交易's 備註 is commentary, not an accounting field: it changes in a closed month too", () => {
  /** Every 交易 as stored, and every audit entry: what a refused write must leave as it was. */
  const everything = async () => [(await db().prepare("SELECT * FROM transactions ORDER BY id").all()).results, (await db().prepare("SELECT * FROM audit_log ORDER BY rowid").all()).results];

  it("when the month is closed, then a 備註 change writes the note and its audit entry, and leaves the 分類, review status and amount as they were", async () => {
    const a = await upsertSourceTxn(db(), src({ date: "2026-02-10", amount_cents: -4900 }));
    // 自動通過 when the month closed: confirming it is what ADR 0003 forbids, so a 備註 change must not
    await categorise(a.id, "6200", { review: "auto", confidence: 0.95 });
    await lock("2026-02");
    const before = (await getTxn(db(), a.id))!;
    const t = await updateTxnNote(db(), a.id, "三月份主機");
    expect(t).toEqual({ ...before, note: "三月份主機", updated_at: expect.any(String), updated_by: "user" });
    expect(await getTxn(db(), a.id)).toEqual(t);
    const [entry] = await auditHistory(db(), "transaction", a.id);
    expect([entry.actor, entry.action, JSON.parse(entry.before_json!), JSON.parse(entry.after_json!)]).toEqual(["user", "update", { note: null }, { note: "三月份主機" }]);
    // Cleared the same way; the same 備註 again writes nothing
    expect((await updateTxnNote(db(), a.id, "")).note).toBeNull();
    const cleared = await everything();
    expect((await updateTxnNote(db(), a.id, "")).note).toBeNull();
    expect(await everything()).toEqual(cleared);
    expect(await getTxn(db(), a.id)).toMatchObject({ category_code: "6200", review_status: "auto", amount_cents: -4900 });
  });

  it("a 交易 a 調整 moved takes a 備註 like any other; a 調整分錄, a 作廢 交易 and a pending one are refused with nothing written", async () => {
    const a = await upsertSourceTxn(db(), src({ date: "2026-02-10" }));
    await categorise(a.id, "6200");
    await lock("2026-02");
    await correctCategory(db(), a.id, { category_code: "6210", reason: "其實是 AI 服務" }, { today: "2026-03-05" });
    expect(await updateTxnNote(db(), a.id, "見 3 月的調整")).toMatchObject({ note: "見 3 月的調整", category_code: "6200", review_status: "confirmed" });
    // Its month reopened, it is still corrected only by 調整, and its 備註 still changes
    await unlockPeriod(db(), "2026-02", "補收據", "2026-03-05");
    expect((await updateTxnNote(db(), a.id, "見調整")).note).toBe("見調整");

    // A 調整分錄's 備註 is the 調整's reason; a 作廢 or pending 交易 is not in the books
    const [pair] = (await db().prepare("SELECT id FROM transactions WHERE adjusts_txn_id = ?").bind(a.id).all<{ id: string }>()).results;
    const voided = await createManualTxn(db(), { account_id: "owner_paid", txn_date: "2026-03-05", amount_cents: -1000, payee: "Example Store", category_code: "6200" });
    await voidManualTxn(db(), voided.id);
    const pending = await upsertSourceTxn(db(), src({ status: "pending" }));
    const before = await everything();
    for (const [id, why] of [[pair.id, "調整分錄不能改備註"], [voided.id, "只有已入帳的交易可以改備註"], [pending.id, "只有已入帳的交易可以改備註"]]) {
      await expect(updateTxnNote(db(), id, "x"), why).rejects.toMatchObject({ status: 400, message: why });
      // The owner's other write refuses it the same way
      await expect(updateTxnByUser(db(), id, { note: "x" }), why).rejects.toMatchObject({ status: 400, message: why });
    }
    expect(await everything()).toEqual(before);
  });
});

describe("the write module owns a 交易's 備註 limit and the 分類 a 確認 was decided on", () => {
  const LONG = "x".repeat(501);
  const TOO_LONG = { status: 400, message: "備註最多 500 字" };

  it("a 備註 longer than 500 is refused by every write of a 備註, with nothing written; 500 is taken", async () => {
    expect(TXN_FIELDS.note.max).toBe(500);
    const t = await upsertSourceTxn(db(), src());
    await categorise(t.id, "6200", { review: "needs_review", confidence: 0.6 });
    const entries = await count("audit_log WHERE entity_id = ?", t.id);
    await expect(updateTxnNote(db(), t.id, LONG)).rejects.toMatchObject(TOO_LONG);
    await expect(updateTxnByUser(db(), t.id, { category_code: "6210", note: LONG })).rejects.toMatchObject(TOO_LONG);
    await expect(createManualTxn(db(), { account_id: "owner_paid", txn_date: "2026-03-05", amount_cents: -4200, payee: "Example Paper Co", category_code: "6200", note: LONG }, "2026-03-20")).rejects.toMatchObject(TOO_LONG);
    expect([(await getTxn(db(), t.id))!.note, await count("audit_log WHERE entity_id = ?", t.id), await count("transactions WHERE source = 'manual'")]).toEqual([null, entries, 0]);
    expect((await updateTxnNote(db(), t.id, "x".repeat(500))).note).toHaveLength(500);
  });

  it("a 調整's reason, which both its entries keep as their 備註, is held to the same limit", async () => {
    const a = await upsertSourceTxn(db(), src({ amount_cents: -4900 }));
    await updateTxnByUser(db(), a.id, { category_code: "6200" });
    await lock("2026-03");
    await expect(correctCategory(db(), a.id, { category_code: "6210", reason: LONG }, { today: "2026-04-08" })).rejects.toMatchObject({ status: 400, message: "調整原因要填，最多 500 字" });
    expect(await count("transactions WHERE adjusts_txn_id = ?", a.id)).toBe(0);
    expect((await correctCategory(db(), a.id, { category_code: "6210", reason: "x".repeat(500) }, { today: "2026-04-08" })).via).toBe("adjust");
  });

  it("the 交易明細 page's 備註 form is refused on the server too", async () => {
    const t = await upsertSourceTxn(db(), src());
    const res = await post(`/transactions/${t.id}/note`, { note: LONG });
    expect([res.status, await res.text()]).toEqual([400, "備註最多 500 字"]);
    expect((await getTxn(db(), t.id))!.note).toBeNull();
  });

  it("a 確認 decided on a 分類 the 交易 no longer has is refused, with nothing written", async () => {
    const t = await upsertSourceTxn(db(), src());
    await categorise(t.id, "6210", { review: "needs_review", confidence: 0.7 });
    const entries = await count("audit_log WHERE entity_id = ?", t.id);
    await expect(confirmTxn(db(), t.id, { decidedOn: { category_code: "6200" } })).rejects.toMatchObject({ status: 409, message: "這筆交易剛剛有變動（分類：6200 → 6210），沒有寫入，請重新整理再看一次" });
    expect([(await getTxn(db(), t.id))!.review_status, await count("audit_log WHERE entity_id = ?", t.id)]).toEqual(["needs_review", entries]);
    expect((await confirmTxn(db(), t.id, { decidedOn: { category_code: "6210" } })).review_status).toBe("confirmed");
  });
});
