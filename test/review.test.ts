import { beforeEach, describe, expect, it } from "vitest";
import { reclassifyWithAI, type AiClassifier } from "../src/classify/engine";
import { reviewTxn } from "../src/ledger/review";
import { correctCategory, createManualTxn, getTxn, txnActions, txnBlockers, updateTxnByUser, upsertSourceTxn, voidManualTxn, type TxnState } from "../src/ledger/write";
import { auditHistory } from "../src/lib/audit";
import { categorise, count, db, fieldsOf, freshDb, html, lock, post, setSetting, src } from "./helpers";

beforeEach(freshDb);


const state = (over: Partial<TxnState> = {}): TxnState => ({
  status: "posted", source: "mercury", review_status: "needs_review", txn_date: "2026-03-10", amount_cents: -4900, adjusts_txn_id: null, raw_json: null,
  category_code: "6200", effective_category_code: "6200", locked: 0, ...over,
});
const on = (t: TxnState) => Object.entries(txnActions(t)).filter(([, v]) => v).map(([k]) => k).sort();

describe("一筆交易能做哪些操作", () => {
  it.each([
    ["已入帳、待確認、沒關帳的銀行交易", state(), ["edit", "reclassify"]],
    ["已確認：不能再請 AI 分類", state({ review_status: "confirmed" }), ["edit"]],
    ["自動通過的：還可以請 AI 再分一次", state({ review_status: "auto" }), ["edit", "reclassify"]],
    ["已關帳：只能調整", state({ locked: 1 }), ["adjust"]],
    ["已關帳又已確認", state({ locked: true, review_status: "confirmed" }), ["adjust"]],
    ["處理中", state({ status: "pending" }), []],
    ["已作廢", state({ status: "void" }), []],
    ["手動交易：多一個作廢", state({ source: "manual", review_status: "confirmed" }), ["edit", "void"]],
    ["已關帳的手動交易：不能作廢", state({ source: "manual", locked: 1 }), ["adjust"]],
    ["調整分錄：什麼都不能改，要更正就再調整原交易", state({ source: "manual", review_status: "confirmed", adjusts_txn_id: "t0" }), []],
    ["已關帳的調整分錄：也不能再調整", state({ source: "manual", review_status: "confirmed", adjusts_txn_id: "t0", locked: 1 }), []],
    ["調整過的交易，月份又打開了：只能再調整", state({ review_status: "auto", effective_category_code: "6210" }), ["adjust"]],
    ["調整過的手動交易，月份又打開了：不能作廢", state({ source: "manual", review_status: "confirmed", effective_category_code: "6210" }), ["adjust"]],
    ["已關帳、金額 0：不影響損益，不用調整", state({ locked: 1, amount_cents: 0 }), []],
  ])("%s", (_name, t, want) => {
    expect(on(t)).toEqual(want);
  });

  it("不能做的原因；已關帳是 409", () => {
    const locked = txnBlockers(state({ locked: 1 }));
    expect(locked.edit).toMatchObject({ status: 409, message: "2026-03 已關帳，不能修改；要更正分類請用「調整分類」" });
    expect(locked.reclassify).toMatchObject({ status: 409, message: "2026-03 已關帳，不能重新分類" });
    expect(locked.adjust).toBeNull();
    expect(txnBlockers(state()).adjust?.message).toContain("還沒關帳");
    expect(txnBlockers(state()).void?.message).toContain("手動新增");
    expect(txnBlockers(state({ status: "pending" })).edit?.message).toContain("已入帳");
    expect(txnBlockers(state({ review_status: "confirmed" })).reclassify?.message).toContain("已經確認");
    expect(txnBlockers(state({ effective_category_code: "6210" })).edit?.message).toBe("這筆交易已經用調整改成 6210，不能直接改分類。要更正請再記一筆調整");
    expect(txnBlockers(state({ adjusts_txn_id: "t0", locked: 1 })).adjust?.message).toBe("調整分錄不能再調整。要更正分類請調整原交易");
    expect(txnBlockers(state({ locked: 1, amount_cents: 0 })).adjust?.message).toBe("金額是 0 的交易不影響損益，不用調整");
  });

  it("確認：只有已入帳、選了分類、月份沒關帳的可以確認", () => {
    expect(txnBlockers(state()).confirm).toBeNull();
    expect(txnBlockers(state({ status: "pending" })).confirm?.message).toBe("只有已入帳的交易可以確認");
    expect(txnBlockers(state({ status: "void" })).confirm?.message).toBe("只有已入帳的交易可以確認");
    expect(txnBlockers(state({ category_code: "9999", effective_category_code: "9999" })).confirm?.message).toBe("還沒選分類，不能確認");
    expect(txnBlockers(state({ locked: 1 })).confirm).toMatchObject({ status: 409, message: "2026-03 已關帳，不能確認" });
    // Not one of the page's buttons: what the 交易明細 page and get_txn offer stays as it was
    expect(Object.keys(txnActions(state())).sort()).toEqual(["adjust", "edit", "reclassify", "void"]);
  });

  it("頁面顯示的按鈕和實際能做的一致", async () => {
    const open = await upsertSourceTxn(db(), src());
    const manual = await createManualTxn(db(), { account_id: "owner_paid", txn_date: "2026-03-05", amount_cents: -1000, payee: "Apple", category_code: "6200" });
    const closed = await upsertSourceTxn(db(), src({ date: "2026-01-10" }));
    await lock("2026-01");
    const pending = await upsertSourceTxn(db(), src({ status: "pending" }));

    const has = async (id: string) => {
      const page = await html(`/transactions/${id}`);
      return ["edit", "void", "adjust", "reclassify"].filter((a) => page.includes(`/transactions/${id}/${a}`));
    };
    expect(await has(open.id)).toEqual(["edit", "reclassify"]);
    expect(await has(manual.id)).toEqual(["edit", "void"]);
    expect(await has(closed.id)).toEqual(["adjust"]);
    expect(await has(pending.id)).toEqual([]);
    // A 調整's two 交易 offer nothing, though their month is open: a 調整 is corrected by adjusting the original again
    await correctCategory(db(), closed.id, { category_code: "6210", reason: "記錯了" });
    const pair = (await db().prepare("SELECT id FROM transactions WHERE adjusts_txn_id = ?").bind(closed.id).all<{ id: string }>()).results;
    for (const r of pair) expect(await has(r.id)).toEqual([]);
    expect(await has(closed.id)).toEqual(["adjust"]);
    // 列表：只有能改分類的那幾列有下拉選單
    const list = await html("/transactions");
    const row = (id: string) => list.slice(list.indexOf(`id="t-${id}"`)).split("</tr>")[0];
    expect(row(open.id)).toContain(`action="/transactions/${open.id}/category"`);
    expect(row(closed.id)).not.toContain("<form");
    expect(row(pending.id)).not.toContain("<form");
    // 沒顯示的操作直接送也會被擋
    expect((await post(`/transactions/${closed.id}/edit`, { category_code: "6200", note: "" })).status).toBe(409);
    expect((await post(`/transactions/${open.id}/void`, {})).status).toBe(400);
    expect((await post(`/transactions/${pending.id}/edit`, { category_code: "6200", note: "" })).status).toBe(400);
    expect((await post(`/transactions/${pending.id}/adjust`, { category_code: "6200", reason: "x" })).status).toBe(400);
    expect((await getTxn(db(), pending.id))!.category_code).toBe("9999");
    // Both forms correct the 分類 as the month's state is when they arrive: a 調整 form sent after the month was
    // reopened corrects by an edit, since a 調整 is only for a closed month
    expect((await post(`/transactions/${open.id}/adjust`, { category_code: "6200", reason: "x" })).status).toBe(303);
    expect(await getTxn(db(), open.id)).toMatchObject({ category_code: "6200", review_status: "confirmed" });
    expect(await count("transactions WHERE adjusts_txn_id = ?", open.id)).toBe(0);
  });
});

describe("交易明細頁的備註", () => {
  it("a 交易 in a closed month, or one a 調整 moved, has a 備註-only form that writes the note alone; a 調整分錄 and a 作廢 交易 have none", async () => {
    const closed = await upsertSourceTxn(db(), src({ date: "2026-01-10" }));
    await categorise(closed.id, "6200", { review: "auto", confidence: 0.95 });
    const open = await upsertSourceTxn(db(), src());
    await lock("2026-01");
    const noteForm = (id: string) => `action="/transactions/${id}/note"`;

    const page = await html(`/transactions/${closed.id}`);
    expect(page).toContain(noteForm(closed.id));
    expect(page).toContain("儲存備註");
    expect(page).not.toContain("儲存並確認");
    // A month still open keeps the one form that edits the 分類 and the 備註 together
    const openPage = await html(`/transactions/${open.id}`);
    expect(openPage).toContain(`action="/transactions/${open.id}/edit"`);
    expect(openPage).not.toContain(noteForm(open.id));

    const res = await post(`/transactions/${closed.id}/note`, { note: "三月份主機" });
    expect([res.status, res.headers.get("Location")]).toEqual([303, `/transactions/${closed.id}`]);
    expect(await getTxn(db(), closed.id)).toMatchObject({ note: "三月份主機", category_code: "6200", review_status: "auto" });
    expect(await html(`/transactions/${closed.id}`)).toContain('value="三月份主機"');

    // A 調整 moved it: still a 備註-only form. Its two 調整分錄 and a 作廢 交易 have none, and refuse one sent anyway
    await correctCategory(db(), closed.id, { category_code: "6210", reason: "記錯了" });
    expect(await html(`/transactions/${closed.id}`)).toContain(noteForm(closed.id));
    const pair = (await db().prepare("SELECT id FROM transactions WHERE adjusts_txn_id = ?").bind(closed.id).all<{ id: string }>()).results.map((r) => r.id);
    const voided = await createManualTxn(db(), { account_id: "owner_paid", txn_date: "2026-03-05", amount_cents: -1000, payee: "Example Store", category_code: "6200" });
    await voidManualTxn(db(), voided.id);
    for (const id of [...pair, voided.id]) {
      expect(await html(`/transactions/${id}`)).not.toContain(noteForm(id));
      expect((await post(`/transactions/${id}/note`, { note: "x" })).status).toBe(400);
    }
    expect(await count("transactions WHERE note = 'x'")).toBe(0);
  });
});

describe("確認一筆交易", () => {
  it("改分類和備註、確認、記成規則（同對象其他待確認的一起分類）", async () => {
    const a = await upsertSourceTxn(db(), src());
    const b = await upsertSourceTxn(db(), src());
    const t = await reviewTxn(db(), a.id, { category_code: "6200", note: "年費", make_rule: true });
    expect(t).toMatchObject({ category_code: "6200", note: "年費", review_status: "confirmed", classified_by: "user" });
    expect(await count("rules WHERE payee_type = 'equals' AND payee_value = 'GITHUB' AND category_code = '6200'")).toBe(1);
    expect(await getTxn(db(), b.id)).toMatchObject({ category_code: "6200", review_status: "confirmed" });
  });

  it("沒給分類就確認目前的；沒勾就不建規則；還是待分類不能確認", async () => {
    const a = await upsertSourceTxn(db(), src());
    await expect(reviewTxn(db(), a.id)).rejects.toThrow("還沒選分類");
    await categorise(a.id, "6200", { review: "needs_review" });
    const t = await reviewTxn(db(), a.id, { category_code: "" });
    expect(t).toMatchObject({ category_code: "6200", review_status: "confirmed", classified_by: "ai:test", note: null });
    expect(await count("rules")).toBe(0);
    await expect(reviewTxn(db(), "nope")).rejects.toMatchObject({ status: 404 });
  });

  it("已關帳的月份：改分類被擋，而且不會建規則", async () => {
    const a = await upsertSourceTxn(db(), src({ date: "2026-01-10" }));
    await categorise(a.id, "6200", { review: "needs_review" });
    await lock("2026-01");
    await expect(reviewTxn(db(), a.id, { category_code: "6210", make_rule: true })).rejects.toMatchObject({ status: 409 });
    expect(await count("rules")).toBe(0);
    expect((await getTxn(db(), a.id))!.review_status).toBe("needs_review");
  });

  it("when the owner re-files, notes and confirms a 交易 in one review, then it is one commit with one audit entry", async () => {
    const a = await upsertSourceTxn(db(), src());
    await reviewTxn(db(), a.id, { category_code: "6200", note: "年費" });
    const log = await auditHistory(db(), "transaction", a.id);
    expect(log).toHaveLength(1);
    expect([log[0].actor, log[0].action]).toEqual(["user", "confirm"]);
    expect(JSON.parse(log[0].before_json!)).toEqual({ category_code: "9999", review_status: "needs_review", note: null });
    expect(JSON.parse(log[0].after_json!)).toEqual({ category_code: "6200", review_status: "confirmed", note: "年費" });
  });

  it("when a review cannot end confirmed, then nothing of it is written", async () => {
    const a = await upsertSourceTxn(db(), src());
    await categorise(a.id, "6200", { review: "needs_review" });
    await expect(reviewTxn(db(), a.id, { category_code: "9999", note: "還不知道" })).rejects.toThrow("還沒選分類");
    expect(await getTxn(db(), a.id)).toMatchObject({ category_code: "6200", review_status: "needs_review", classified_by: "ai:test", note: null });
  });

  it("correcting a 分類: an edit that confirms while the month is open, a 調整 with a reason once it is closed", async () => {
    const open = await upsertSourceTxn(db(), src());
    expect(await correctCategory(db(), open.id, { category_code: "6210", reason: "其實是 AI 服務" })).toMatchObject({ via: "edit", txn: { category_code: "6210", review_status: "confirmed" } });
    expect(JSON.parse((await auditHistory(db(), "transaction", open.id))[0].after_json!)).toMatchObject({ category_code: "6210", reason: "其實是 AI 服務" });

    const closed = await upsertSourceTxn(db(), src({ date: "2026-01-10" }));
    await categorise(closed.id, "6200");
    await lock("2026-01");
    // Without a reason it cannot be a 調整: a caller with no reason field gets the edit's refusal, a blank reason is asked for
    await expect(correctCategory(db(), closed.id, { category_code: "6210" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("請用「調整分類」") });
    await expect(correctCategory(db(), closed.id, { category_code: "6210", reason: " " })).rejects.toThrow("調整原因要填，最多 500 字");
    expect(await correctCategory(db(), closed.id, { category_code: "6210", reason: "其實是 AI 服務" }, { today: "2026-03-20" })).toMatchObject({ via: "adjust" });
    expect(await count("transactions WHERE adjusts_txn_id = ? AND txn_date = '2026-03-20'", closed.id)).toBe(2);
    expect((await getTxn(db(), closed.id))!.category_code).toBe("6200");

    const pending = await upsertSourceTxn(db(), src({ status: "pending" }));
    await expect(correctCategory(db(), pending.id, { category_code: "6210", reason: "x" })).rejects.toThrow("已入帳");
  });

  it("交易明細頁的「儲存並確認」和「作廢」", async () => {
    const a = await upsertSourceTxn(db(), src());
    const res = await post(`/transactions/${a.id}/edit`, { category_code: "6200", note: "年費", make_rule: "1" });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe(`/transactions/${a.id}`);
    expect(await getTxn(db(), a.id)).toMatchObject({ category_code: "6200", note: "年費", review_status: "confirmed" });
    expect(await count("rules WHERE payee_value = 'GITHUB'")).toBe(1);

    const m = await createManualTxn(db(), { account_id: "owner_paid", txn_date: "2026-03-05", amount_cents: -1000, payee: "Apple", category_code: "6200" });
    expect((await post(`/transactions/${m.id}/void`, {})).status).toBe(303);
    expect((await getTxn(db(), m.id))!.status).toBe("void");
    expect((await auditHistory(db(), "transaction", m.id)).map((h) => h.action)).toContain("void");
    await voidManualTxn(db(), m.id); // 再作廢一次不會出錯，也不多記
    expect(await count("audit_log WHERE entity_id = ? AND action = 'void'", m.id)).toBe(1);
  });
});

describe("請 AI 重新分類的結果和紀錄", () => {
  const answer = (code: string, confidence = 0.9): AiClassifier => async (items) => ({ model: "test-model", results: items.map((i) => ({ id: i.id, category_code: code, confidence, reason: "重試" })) });

  it("回傳分類後的交易，並記一筆「你請 AI 重新分類」", async () => {
    const a = await upsertSourceTxn(db(), src());
    const after = await reclassifyWithAI(db(), answer("6910"), a.id, " 換匯手續費 ");
    expect(after).toMatchObject({ id: a.id, category_code: "6910", review_status: "needs_review" });
    const log = (await auditHistory(db(), "transaction", a.id)).filter((h) => h.action === "reclassify");
    expect(log).toHaveLength(1);
    expect(log[0].actor).toBe("user");
    expect(JSON.parse(log[0].after_json!)).toEqual({ hint: "換匯手續費", category_code: "6910" });
    // Written in the same batch as the 分類, with the row it replaced
    expect(JSON.parse(log[0].before_json!)).toEqual({ category_code: "9999", review_status: "needs_review" });
  });

  it("when a 交易 the owner filed is back in 待確認 and the owner asks the AI, then the AI's answer is written: the request is the owner's", async () => {
    // The bank changed the amount of a confirmed 交易
    const t = src();
    const a = await upsertSourceTxn(db(), t);
    await reviewTxn(db(), a.id, { category_code: "6200" });
    await upsertSourceTxn(db(), { ...t, amount_cents: -5900 });
    expect(await getTxn(db(), a.id)).toMatchObject({ classified_by: "user", review_status: "needs_review" });
    expect(await reclassifyWithAI(db(), answer("6210"), a.id)).toMatchObject({ category_code: "6210", classified_by: "ai:test-model" });
    // The owner put it back on 待分類
    await updateTxnByUser(db(), a.id, { category_code: "9999" });
    expect(await reclassifyWithAI(db(), answer("6200"), a.id)).toMatchObject({ category_code: "6200", classified_by: "ai:test-model" });
  });

  it("被擋下來或 AI 失敗時不記", async () => {
    const a = await upsertSourceTxn(db(), src());
    await expect(reclassifyWithAI(db(), async () => { throw new Error("overloaded"); }, a.id)).rejects.toThrow("AI 分類失敗");
    await reviewTxn(db(), a.id, { category_code: "6200" });
    await expect(reclassifyWithAI(db(), answer("6210"), a.id)).rejects.toThrow("已經確認");
    expect(await count("audit_log WHERE action = 'reclassify'")).toBe(0);
  });
});

describe("待確認頁：「AI 沒把握」 and the 規則 pre-check (the two settings)", () => {
  /** The 待確認 page's cards, in order: each card's 交易 id and its HTML. */
  const cards = async (q = "") =>
    (await html(`/review${q}`)).split('<div class="card" id="r-').slice(1).map((c) => ({ id: c.slice(0, c.indexOf('"')), html: c }));
  const order = async (q = "") => (await cards(q)).map((c) => c.id);
  const card = async (id: string) => (await cards()).find((c) => c.id === id)!.html;
  const unsure = async (id: string) => (await card(id)).includes("AI 沒把握");
  const prechecked = async (id: string) => /name="make_rule" value="1" checked/.test(await card(id));
  /** A 交易 of `payee` on `date` the AI filed under `code` with `confidence`, waiting in 待確認; null: nobody filed it. */
  const suggested = async (date: string, confidence: number | null, code = "6200", payee = "GitHub") => {
    const t = await upsertSourceTxn(db(), src({ date, source_ts: `${date}T18:00:00Z`, payee_raw: payee }));
    if (confidence != null) await categorise(t.id, code, { review: "needs_review", confidence });
    return t.id;
  };
  /** `n` 交易 of `payee` the owner confirmed under `code`. */
  const confirmed = async (n: number, code: string, payee = "GitHub") => {
    for (let i = 0; i < n; i++) await reviewTxn(db(), await suggested("2026-02-10", null, code, payee), { category_code: code });
  };

  it("when the AI's confidence is below the 信心度門檻, then its card is marked 「AI 沒把握」 and listed before the others, which keep their order", async () => {
    const a = await suggested("2026-03-01", 0.9);
    const b = await suggested("2026-03-02", null); // no suggestion: nothing to be unsure of
    const d = await suggested("2026-03-03", 0.4);
    const e = await suggested("2026-03-04", 0.6);
    const f = await suggested("2026-03-05", 0.85); // at the 門檻 (0.85) is not below it
    expect(await order()).toEqual([e, d, f, b, a]);
    expect(await order("?sort=old")).toEqual([d, e, a, b, f]);
    expect(await Promise.all([a, b, d, e, f].map(unsure))).toEqual([false, false, true, true, false]);
    // The two confidence orders already order by confidence
    expect(await order("?sort=low")).toEqual([d, e, f, a, b]);
    expect(await order("?sort=high")).toEqual([a, f, e, d, b]);

    // The 門檻 is the 設定 page's
    await setSetting(db(), "confidence_threshold", 0.5);
    expect(await order()).toEqual([d, f, e, b, a]);
    expect(await Promise.all([a, b, d, e, f].map(unsure))).toEqual([false, false, true, false, false]);
  });

  it("when a 規則 or the owner filed the card, then it is not marked, whatever AI confidence the 交易 still carries", async () => {
    const owner = await suggested("2026-03-01", 0.4);
    await updateTxnByUser(db(), owner, { category_code: "9999" }); // the owner put it back on 待分類
    expect(await getTxn(db(), owner)).toMatchObject({ classified_by: "user", ai_confidence: 0.4, review_status: "needs_review" });
    expect(await unsure(owner)).toBe(false);
  });

  it("when the owner confirmed the card's 分類 for its payee at least 確認筆數 times, then 「這個對象以後都這樣分」 is checked; with fewer, unchecked", async () => {
    await confirmed(2, "6200");
    await confirmed(1, "6200", "Linear");
    const sure = await suggested("2026-03-10", 0.95);
    const other = await suggested("2026-03-11", 0.95, "6210"); // the payee's history is of another 分類
    const once = await suggested("2026-03-12", 0.95, "6200", "Linear");
    const open = await suggested("2026-03-13", null); // 待分類: nothing to make a 規則 of
    const nameless = await suggested("2026-03-14", 0.95, "6200", "");
    expect(await Promise.all([sure, other, once, open, nameless].map(prechecked))).toEqual([true, false, false, false, false]);

    // The 確認筆數 is the 設定 page's; 0 turns the pre-check off, so no card starts checked on no history at all
    await setSetting(db(), "ai_trust_min_confirmed", 1);
    expect(await Promise.all([sure, other, once, open, nameless].map(prechecked))).toEqual([true, false, true, false, false]);
    await setSetting(db(), "ai_trust_min_confirmed", 0);
    expect(await Promise.all([sure, other, once, open, nameless].map(prechecked))).toEqual([false, false, false, false, false]);
  });

  it("when the card is a Treasury 交易, then the box starts unchecked however often: its payee is the account, so the 規則 would file every Treasury type with no 固定對應 alike", async () => {
    const treasury = (date: string) => src({ date, payee_raw: "Mercury Treasury", raw_json: JSON.stringify({ type: "maturityPosted" }) });
    for (let i = 0; i < 3; i++) await reviewTxn(db(), (await upsertSourceTxn(db(), treasury("2026-02-10"))).id, { category_code: "4950" });
    const t = await upsertSourceTxn(db(), treasury("2026-03-10"));
    await categorise(t.id, "4950", { review: "needs_review", confidence: 0.95 });
    expect(await prechecked(t.id)).toBe(false);
  });

  it("the history is the AI's: a 交易 adjusted to another 分類 counts there once, and the 調整's own rows do not count", async () => {
    // Two of the payee's 交易 confirmed on 6200 in February, closed, then each corrected by a 調整 to 6210
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const t = await upsertSourceTxn(db(), src({ date: "2026-02-10" }));
      await updateTxnByUser(db(), t.id, { category_code: "6200" });
      ids.push(t.id);
    }
    await lock("2026-02");
    for (const id of ids) await correctCategory(db(), id, { category_code: "6210", reason: "Example correction" }, { today: "2026-03-05" });
    const to6210 = await suggested("2026-03-06", 0.95, "6210");
    const to6200 = await suggested("2026-03-07", 0.95, "6200");
    expect(await prechecked(to6210)).toBe(true);
    expect(await prechecked(to6200)).toBe(false);
    // Three needed: the two 調整 pairs would make it, were their rows counted
    await setSetting(db(), "ai_trust_min_confirmed", 3);
    expect(await prechecked(to6210)).toBe(false);
  });

  describe("確認全部有把握的", () => {
    /** The cards marked 「有把握」, in page order */
    const sure = async () => (await cards()).filter((c) => c.html.includes('<span class="chip ok">有把握</span>')).map((c) => c.id);
    /** What the page's button sends: the cards it showed, each with what it showed */
    const sent = async () => (await fieldsOf(await html("/review"), "/review/confirm-sure")).items;
    const bulk = (items: string) => post("/review/confirm-sure", { items });

    it("a card is 有把握 when the AI is at or above the 信心度門檻 and the owner confirmed its 分類 for the payee 確認筆數 times; the button counts and sends just those", async () => {
      await confirmed(2, "6200");
      const yes = await suggested("2026-03-10", 0.85);
      await suggested("2026-03-11", 0.84); // below the 門檻
      await suggested("2026-03-12", 0.95, "6210"); // the history backs another 分類
      await suggested("2026-03-13", 0.95, "6200", "Linear"); // a payee never confirmed
      expect(await sure()).toEqual([yes]);
      expect(await html("/review")).toContain("確認全部有把握的（1 筆）");
      expect(JSON.parse(await sent())).toEqual([{ id: yes, txn_date: "2026-03-10", amount_cents: -4900, payee: "GitHub", category_code: "6200" }]);

      // A 大額 交易 is always looked at one by one
      const big = await upsertSourceTxn(db(), src({ date: "2026-03-15", source_ts: "2026-03-15T18:00:00Z", payee_raw: "GitHub", amount_cents: -500000 }));
      await categorise(big.id, "6200", { review: "needs_review", confidence: 0.99 });
      expect(await sure()).toEqual([yes]);
    });

    it("with no 有把握 card, there is no button", async () => {
      await suggested("2026-03-10", 0.95);
      expect(await html("/review")).not.toContain("確認全部有把握的");
      expect(await sent()).toBeUndefined();
    });

    it("confirms each card sent on the 分類 it showed, one audit entry each, and makes no 規則", async () => {
      await confirmed(2, "6200");
      const a = await suggested("2026-03-10", 0.9);
      const b = await suggested("2026-03-11", 0.95);
      const rules = await count("rules");
      const audits = await count("audit_log");
      const res = await bulk(await sent());
      expect(res.status).toBe(303);
      expect(res.headers.get("Location")).toBe("/review?confirmed=2");
      for (const id of [a, b]) expect(await getTxn(db(), id)).toMatchObject({ category_code: "6200", review_status: "confirmed" });
      expect(await count("rules")).toBe(rules);
      expect(await count("audit_log")).toBe(audits + 2);
      expect(await html("/review?confirmed=2")).toContain("已確認 2 筆。");
    });

    it("skips a card that changed after the page showed it: another 分類, no longer 有把握, a closed month, or not a 交易; one the owner confirmed by itself is done, not skipped", async () => {
      await confirmed(2, "6200");
      const moved = await suggested("2026-03-10", 0.9);
      const unsure = await suggested("2026-03-11", 0.9);
      const done = await suggested("2026-03-12", 0.9);
      const closed = await suggested("2026-01-12", 0.9);
      const ok = await suggested("2026-03-13", 0.9);
      const shown = JSON.parse(await sent());
      await categorise(moved, "6210", { review: "needs_review", confidence: 0.9 }); // the AI asked again: another 分類
      await categorise(unsure, "6200", { review: "needs_review", confidence: 0.3 });
      await reviewTxn(db(), done);
      await lock("2026-01");
      expect(shown).toHaveLength(5);
      const res = await bulk(JSON.stringify([...shown, { ...shown[0], id: "nope" }, "garbage"]));
      expect(res.headers.get("Location")).toBe("/review?confirmed=1&skipped=5");
      expect(await getTxn(db(), ok)).toMatchObject({ review_status: "confirmed" });
      for (const id of [moved, unsure, closed]) expect(await getTxn(db(), id)).toMatchObject({ review_status: "needs_review" });
      expect(await getTxn(db(), moved)).toMatchObject({ category_code: "6210" });
      expect(await html("/review?confirmed=1&skipped=5")).toContain("已確認 1 筆。5 筆在頁面打開後變了，沒有確認，請一張一張看。");
    });

    it("refuses a request from another site, like every write", async () => {
      await confirmed(2, "6200");
      const a = await suggested("2026-03-10", 0.9);
      const res = await post("/review/confirm-sure", { items: await sent() }, { headers: { Origin: "https://evil.example.com" } });
      expect(res.status).toBe(403);
      expect(await getTxn(db(), a)).toMatchObject({ review_status: "needs_review" });
    });
  });
});
