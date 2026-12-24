// One answer to "can this 交易 be filed under that 會計科目 now, and how" (correctionTo in src/ledger/write.ts): the
// owner's writes, the pages' buttons and the AI 指令's 改分類 提案 all ask it, so none offers what the write refuses.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { editOf, getCategory, updateCategory } from "../src/categories";
import { commandTools } from "../src/command/tools";
import { correctCategory, correctionTo, getTxn, updateTxnByUser, upsertSourceTxn, type TxnState } from "../src/ledger/write";
import { LedgerError } from "../src/lib/errors";
import { mapGlCode, saveRule } from "../src/rules";
import { NO_CONDITIONS } from "../src/rule-conditions";
import { categorise, count, db, fieldsOf, freshDb, html, lock, post, scripted, sendMessage, src } from "./helpers";

beforeEach(freshDb);

const TODAY = "2026-03-20";
type Tools = ReturnType<typeof commandTools>["tools"];
const call = async (name: string, input: unknown) => {
  const tools: Tools = commandTools(db(), { today: TODAY }).tools;
  const t = tools.find((x) => x.name === name)!;
  return JSON.parse(await t.run(t.input.parse(input)));
};
async function proposed(name: string, input: unknown) {
  const r = await sendMessage(db(), env.BUCKET, scripted({ steps: [[name, input]] }).agent, { text: "x", files: [] }, TODAY);
  return { conversationId: r.conversationId, p: r.turn.proposals[0] };
}
/** A 交易 of 2026-02 filed under 6200 */
async function filed() {
  const t = await upsertSourceTxn(db(), src({ payee_raw: "Example Host", amount_cents: -2400, date: "2026-02-10" }));
  await categorise(t.id, "6200");
  return t.id;
}
const turnOff = async (code: string) => updateCategory(db(), code, { ...editOf((await getCategory(db(), code))!), active: false });

describe("correctionTo", () => {
  const state = (over: Partial<TxnState> = {}): TxnState => ({
    status: "posted", source: "mercury", review_status: "confirmed", txn_date: "2026-02-10", amount_cents: -2400, adjusts_txn_id: null, raw_json: null,
    category_code: "6200", effective_category_code: "6200", locked: 0, ...over,
  });
  const to = (code: string, active = true) => ({ code, active });
  const say = (t: TxnState, x: ReturnType<typeof to>) => {
    const r = correctionTo(t, x);
    return r instanceof LedgerError ? r.message : r;
  };

  it.each([
    ["an open month: an edit", state(), to("6210"), "edit"],
    ["a closed month: a 調整", state({ locked: 1 }), to("6210"), "adjust"],
    ["moved by a 調整, month open again: another 調整", state({ effective_category_code: "6210" }), to("6990"), "adjust"],
    ["where it is already", state(), to("6200"), "unchanged"],
    ["where a 調整 left it already", state({ locked: 1, effective_category_code: "6210" }), to("6210"), "unchanged"],
    ["back to where it was before its 調整", state({ locked: 1, effective_category_code: "6210" }), to("6200"), "adjust"],
    ["a 會計科目 turned off, or none", state(), to("6065", false), "分類 6065 不存在或已停用"],
    ["the same in a closed month", state({ locked: 1 }), to("6065", false), "分類 6065 不存在或已停用"],
    ["待分類, in an open month", state(), to("9999"), "還沒選分類，不能確認"],
    ["待分類, in a closed month", state({ locked: 1 }), to("9999"), "調整要選一個分類，不能調整成待分類"],
    ["a pending 交易, whatever the 會計科目", state({ status: "pending" }), to("9999"), "只有已入帳的交易可以改分類"],
    ["one of a 調整's two 交易", state({ adjusts_txn_id: "t0" }), to("6210"), "調整分錄不能修改。要更正分類請調整原交易"],
  ])("%s", (_name, t, x, want) => {
    expect(say(t, x)).toBe(want);
  });
});

describe("a 調整 is never to 待分類: it would wait nowhere the owner can see, and its own month could not be closed", () => {
  it("the write refuses it and writes nothing; the 交易明細 form does not offer it", async () => {
    const id = await filed();
    await lock("2026-02");
    await expect(correctCategory(db(), id, { category_code: "9999", reason: "還不確定" }, { today: TODAY })).rejects.toThrow("調整要選一個分類");
    const res = await post(`/transactions/${id}/adjust`, { category_code: "9999", reason: "還不確定" });
    expect([res.status, await count("transactions WHERE adjusts_txn_id = ?", id)]).toEqual([400, 0]);
    const page = await html(`/transactions/${id}`);
    expect(page).toContain(`/transactions/${id}/adjust`);
    expect(page).not.toContain('<option value="9999"');
  });

  it("an edit on the 交易 list may still send a 交易 back to 待確認, and only that list offers it", async () => {
    const id = await filed();
    expect(await updateTxnByUser(db(), id, { category_code: "9999" })).toMatchObject({ category_code: "9999", review_status: "needs_review" });
    await categorise(id, "6200");
    expect(await html("/transactions")).toContain('<option value="9999"');
    expect(await html(`/transactions/${id}`)).not.toContain('<option value="9999"');
  });
});

describe("a 改分類 提案 asks the same question as the write", () => {
  it("to 待分類: not made, in an open month or a closed one", async () => {
    const id = await filed();
    const input = { txn_id: id, category_code: "9999", reason: "還不確定" };
    expect(await call("propose_category_change", input)).toEqual({ error: "還沒選分類，不能確認" });
    await lock("2026-02");
    expect(await call("propose_category_change", input)).toEqual({ error: "調整要選一個分類，不能調整成待分類" });
  });

  it("a 會計科目 turned off since: its card says confirming would fail, and with which words", async () => {
    const id = await filed();
    const { conversationId, p } = await proposed("propose_category_change", { txn_id: id, category_code: "6120", reason: "聚餐" });
    await turnOff("6120");
    expect(await html(`/command/${conversationId}`)).toContain("分類 6120 不存在或已停用，確認時會失敗");
    const res = await post(`/command/proposals/${p.id}/confirm`, { category_code: "6120", reason: "聚餐" });
    expect([res.status, await res.text()]).toEqual([400, "分類 6120 不存在或已停用"]);
    // With another 會計科目 chosen on the card it can be confirmed: the card's fields are judged, not the 提案
    expect((await post(`/command/proposals/${p.id}/confirm`, { category_code: "6210", reason: "聚餐" })).status).toBe(200);
    expect(await getTxn(db(), id)).toMatchObject({ category_code: "6210" });
  });

  it("the 交易 is there already: the tool refuses it, the card says so, and a stale card is refused", async () => {
    const id = await filed();
    const input = { txn_id: id, category_code: "6210", reason: "記錯了" };
    const { conversationId, p } = await proposed("propose_category_change", input);
    await updateTxnByUser(db(), id, { category_code: "6210" });
    expect(await call("propose_category_change", input)).toEqual({ error: "已經是這個分類了" });
    expect(await html(`/command/${conversationId}`)).toContain("已經是這個分類了，確認不會有變更");
    const res = await post(`/command/proposals/${p.id}/confirm`, { category_code: "6210", reason: "記錯了" });
    expect([res.status, await res.text()]).toEqual([409, "已經是這個分類了，沒有變更"]);
  });

  it("the 交易 is there already but still waits in 待確認: the card confirms it, and the tool points to the 提案 that does", async () => {
    const { id } = await upsertSourceTxn(db(), src({ payee_raw: "Example Host", amount_cents: -2400, date: "2026-02-10" }));
    const input = { txn_id: id, category_code: "6210", reason: "AI 服務" };
    const { conversationId, p } = await proposed("propose_category_change", input);
    await categorise(id, "6210", { review: "needs_review", confidence: 0.9 }); // Meanwhile the AI filed it there
    expect(await call("propose_category_change", input)).toEqual({ error: "已經是這個分類了；要確認它就用 propose_txn_change 的 confirm" });
    const page = await html(`/command/${conversationId}`);
    expect(page).toContain("已經是這個分類了，確認後只標成已確認");
    expect((await post(`/command/proposals/${p.id}/confirm`, await fieldsOf(page, `/command/proposals/${p.id}/confirm`))).status).toBe(200);
    expect(await getTxn(db(), id)).toMatchObject({ category_code: "6210", review_status: "confirmed" });
  });
});

describe("請 AI 重新分類 of a Stripe payment with sales tax", () => {
  it("is offered nowhere, since asking is always refused", async () => {
    await db().prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date) VALUES ('stripe_acct_test1', 'Example Stripe', 'bank', 'stripe', 'stripe', 'acct_test1', '2025-01-01')").run();
    const payment = (tax: number) => JSON.stringify({ reporting_category: "charge", type: "charge", part: "gross", amount: 2160, fee: 93, net: 2067, currency: "usd", amount_tax: tax, products: [], livemode: false });
    const add = async (tax: number) => (await upsertSourceTxn(db(), { ...src({ amount_cents: 2160, payee_raw: "Stripe", raw_json: payment(tax) }), source: "stripe", account_id: "stripe_acct_test1" })).id;
    const [taxed, plain] = [await add(160), await add(0)];
    const review = await html("/review");
    expect([review.includes(`ai-${taxed}`), review.includes(`ai-${plain}`)]).toEqual([false, true]);
    expect(await html(`/transactions/${taxed}`)).not.toContain(`/transactions/${taxed}/reclassify`);
    expect((await call("get_txn", { id: taxed })).can.reclassify).toBe(false);
    const refused = await call("propose_txn_change", { txn_id: taxed, action: "reclassify" });
    expect(refused.error).toContain("含銷售稅，不送 AI 分類");
    const res = await post(`/transactions/${taxed}/reclassify`, { hint: "" });
    expect([res.status, await res.text()]).toEqual([400, refused.error]);
  });
});

describe("a 規則 never files under 待分類: it would take 交易 out of the AI's queue and leave them unfiled", () => {
  it("refused by the form, the GL code 對照 and the AI 指令's 提案; a waiting 交易 keeps its AI suggestion", async () => {
    const t = await upsertSourceTxn(db(), src({ payee_raw: "Example Host", raw_json: JSON.stringify({ kind: "outgoingPayment", generalLedgerCodeName: "500 - Office" }) }));
    await categorise(t.id, "6200", { review: "needs_review", confidence: 0.6 });
    const why = "規則要選一個分類，不能是待分類";
    await expect(saveRule(db(), { ...NO_CONDITIONS, priority: 100, payee_type: "equals", payee_value: "EXAMPLE HOST", category_code: "9999", auto_confirm: 0 })).rejects.toThrow(why);
    await expect(mapGlCode(db(), "500 - Office", "9999")).rejects.toThrow(why);
    const res = await post("/rules", { payee_type: "equals", payee_value: "EXAMPLE HOST", category_code: "9999", priority: "100" });
    expect([res.status, await res.text()]).toEqual([400, why]);
    expect(await call("propose_rule", { payee_type: "equals", payee_value: "Example Host", category_code: "9999", auto_confirm: false })).toEqual({ error: why });
    expect(await count("rules")).toBe(0);
    expect(await getTxn(db(), t.id)).toMatchObject({ category_code: "6200", classified_by: "ai:test", ai_confidence: 0.6 });
  });
});
