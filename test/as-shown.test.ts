// A decision is about what the page showed. A page left open sends back what it showed of the thing it decides on, and one
// the thing has moved away from since (the sync, another tab, a 規則) writes nothing and says what changed.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { editOf, getCategory, updateCategory } from "../src/categories";
import { getProposal } from "../src/command/proposals";
import { addCustomDeadline, getDeadline, setDeadlineCategory } from "../src/deadlines";
import { reviewTxn } from "../src/ledger/review";
import { getTxn, updateTxnByUser, updateTxnNote, upsertSourceTxn, type SourceTxn } from "../src/ledger/write";
import { NO_CONDITIONS } from "../src/rule-conditions";
import { getRule, mapGlCode, saveRule, type RuleInput } from "../src/rules";
import { categorise, count, db, fieldsOf, freshDb, html, lock, one, post, scripted, sendMessage, setSetting, src } from "./helpers";

beforeEach(freshDb);

const TODAY = "2026-03-20";
const RELOAD = "，沒有寫入，請重新整理再看一次";

/** A 交易 a sync brought and the AI filed under 6200, waiting in 待確認; `sync` is what the source says of it next. */
async function waiting(over: Partial<SourceTxn> = {}) {
  const t = src({ payee_raw: "Example Host", amount_cents: -2400, ...over });
  const { id } = await upsertSourceTxn(db(), t);
  await categorise(id, "6200", { review: "needs_review", confidence: 0.95 });
  return { id, sync: (next: Partial<SourceTxn>) => upsertSourceTxn(db(), { ...t, ...next }) };
}
const txn = async (id: string) => (await getTxn(db(), id))!;

const GITHUB: RuleInput = { ...NO_CONDITIONS, priority: 100, payee_type: "equals", payee_value: "GITHUB", category_code: "6200", auto_confirm: 1 };

/** A 提案 on something that exists: the step that makes it, what happens to the thing meanwhile, and how that reads. */
interface Moved {
  kind: string;
  make: () => Promise<{ step: [string, unknown]; meanwhile: () => Promise<unknown>; says: string; as: () => Promise<unknown> }>;
}
const MOVED: Moved[] = [
  { kind: "txn_confirm", make: async () => {
    const { id, sync } = await waiting();
    return { step: ["propose_txn_change", { txn_id: id, action: "confirm" }], meanwhile: () => sync({ amount_cents: -240000 }), says: "這筆交易剛剛有變動（金額：-$24.00 → -$2,400.00）", as: async () => (await txn(id)).review_status };
  } },
  { kind: "category", make: async () => {
    const { id } = await waiting();
    return { step: ["propose_category_change", { txn_id: id, category_code: "6210", reason: "AI" }], meanwhile: () => updateTxnByUser(db(), id, { category_code: "6990" }), says: "這筆交易剛剛有變動（分類：6200 → 6990）", as: async () => (await txn(id)).category_code };
  } },
  { kind: "txn_edit", make: async () => {
    const { id } = await waiting();
    await updateTxnNote(db(), id, "月費");
    return { step: ["propose_txn_change", { txn_id: id, action: "edit", note: "年費" }], meanwhile: () => updateTxnNote(db(), id, "三月的月費"), says: "這筆交易剛剛有變動（備註：月費 → 三月的月費）", as: async () => (await txn(id)).note };
  } },
  { kind: "txn_reclassify", make: async () => {
    const { id } = await waiting();
    return { step: ["propose_txn_change", { txn_id: id, action: "reclassify" }], meanwhile: () => categorise(id, "6210", { review: "needs_review", confidence: 0.5 }), says: "這筆交易剛剛有變動（分類：6200 → 6210）", as: async () => (await txn(id)).category_code };
  } },
  { kind: "reminder_complete", make: async () => {
    const id = await addCustomDeadline(db(), { title: "網域續約", due_date: "2026-05-01", repeat_months: 12, category: "renewal", note: "" }, TODAY);
    return { step: ["propose_reminder_change", { id, action: "complete" }], meanwhile: () => setDeadlineCategory(db(), id, "tax"), says: "這個提醒事項剛剛有變動（類別：renewal → tax）", as: async () => (await getDeadline(db(), id))!.done_at };
  } },
  { kind: "coa_edit", make: async () => {
    const c = (await getCategory(db(), "6120"))!;
    return { step: ["propose_coa_edit", { code: "6120", name: "客戶餐費" }], meanwhile: () => updateCategory(db(), "6120", { ...editOf(c), description: "和客戶吃飯。" }), says: `這個會計科目剛剛有變動（說明：${c.description} → 和客戶吃飯。）`, as: async () => editOf((await getCategory(db(), "6120"))!) };
  } },
  { kind: "rule_edit", make: async () => {
    const id = await saveRule(db(), GITHUB);
    return { step: ["propose_rule_edit", { id, category_code: "6210" }], meanwhile: () => saveRule(db(), { ...GITHUB, priority: 20 }, id), says: "這條規則剛剛有變動（優先：100 → 20）", as: async () => getRule(db(), id) };
  } },
  { kind: "rule_disable", make: async () => {
    const id = await saveRule(db(), GITHUB);
    return { step: ["propose_rule_switch", { id, active: false }], meanwhile: () => saveRule(db(), { ...GITHUB, category_code: "6210" }, id), says: "這條規則剛剛有變動（分類：6200 → 6210）", as: async () => getRule(db(), id) };
  } },
  { kind: "rule_gl", make: async () => {
    await upsertSourceTxn(db(), src({ payee_raw: "Example Office Store", raw_json: JSON.stringify({ kind: "outgoingPayment", generalLedgerCodeName: "500 - Office" }) }));
    await mapGlCode(db(), "500 - Office", "6200");
    return { step: ["propose_gl_mapping", { gl_code: "500 - Office", category_code: "6060" }], meanwhile: () => mapGlCode(db(), "500 - Office", "6990"), says: "這條規則剛剛有變動（分類：6200 → 6990）", as: () => one("SELECT category_code FROM rules WHERE gl_code = '500 - Office'") };
  } },
];

describe("a 提案 card left open", () => {
  it.each(MOVED)("$kind: what it would change moved since the card was drawn, so nothing is written and it stays open; drawn again, it can be confirmed", async ({ kind, make }) => {
    const { step, meanwhile, says, as } = await make();
    const r = await sendMessage(db(), env.BUCKET, scripted({ steps: [step] }).agent, { text: "x", files: [] }, TODAY);
    const [p] = r.turn.proposals;
    expect(p.kind).toBe(kind);
    const confirm = `/command/proposals/${p.id}/confirm`;
    const ai = { classifier: async () => ({ model: "fake", results: [] }) };
    const open = await fieldsOf(await html(`/command/${r.conversationId}`), confirm);
    await meanwhile();
    const now = await as();
    const res = await post(confirm, open, { ai });
    expect([res.status, await res.text()]).toEqual([409, says + RELOAD]);
    expect(await as()).toEqual(now);
    expect((await getProposal(db(), p.id))!.status).toBe("open");
    if (kind === "txn_reclassify") return; // It would ask the AI, which has no answer here
    expect((await post(confirm, await fieldsOf(await html(`/command/${r.conversationId}`), confirm), { ai })).status).toBe(200);
    expect((await getProposal(db(), p.id))!.status).toBe("confirmed");
  });

  it("a 備註 card is about the 備註: a new amount does not hold it back", async () => {
    const { id, sync } = await waiting();
    const r = await sendMessage(db(), env.BUCKET, scripted({ steps: [["propose_txn_change", { txn_id: id, action: "edit", note: "年費" }]] }).agent, { text: "x", files: [] }, TODAY);
    const confirm = `/command/proposals/${r.turn.proposals[0].id}/confirm`;
    const open = await fieldsOf(await html(`/command/${r.conversationId}`), confirm);
    await sync({ amount_cents: -240000 });
    expect((await post(confirm, open)).status).toBe(200);
    expect(await txn(id)).toMatchObject({ note: "年費", amount_cents: -240000, review_status: "needs_review" });
  });
});

describe("a page left open", () => {
  /** `page`'s form to `action`, drawn before `meanwhile` and sent after it. */
  async function sentLate(page: string, action: string, meanwhile: () => Promise<unknown>, over: Record<string, string> = {}) {
    const open = await fieldsOf(await html(page), action);
    await meanwhile();
    const res = await post(action, { ...open, ...over });
    return [res.status, await res.text()];
  }

  it("a 待確認 card, the 交易 page and the 交易 list do not confirm an amount they never showed", async () => {
    const { id, sync } = await waiting();
    const says = (was: string, now: string) => [409, `這筆交易剛剛有變動（金額：${was} → ${now}）${RELOAD}`];
    expect(await sentLate("/review", `/transactions/${id}/confirm`, () => sync({ amount_cents: -2500 }))).toEqual(says("-$24.00", "-$25.00"));
    expect(await sentLate(`/transactions/${id}`, `/transactions/${id}/edit`, () => sync({ amount_cents: -2600 }))).toEqual(says("-$25.00", "-$26.00"));
    expect(await sentLate("/transactions", `/transactions/${id}/category`, () => sync({ amount_cents: -2700 }), { category_code: "6210" })).toEqual(says("-$26.00", "-$27.00"));
    expect(await txn(id)).toMatchObject({ category_code: "6200", review_status: "needs_review" });
    // Drawn again, it is confirmed
    expect((await post(`/transactions/${id}/confirm`, await fieldsOf(await html("/review"), `/transactions/${id}/confirm`))).status).toBe(200);
    expect(await txn(id)).toMatchObject({ category_code: "6200", review_status: "confirmed", amount_cents: -2700 });
  });

  it("a 待確認 card does not file back what another tab filed since", async () => {
    const { id } = await waiting();
    const sent = await sentLate("/review", `/transactions/${id}/confirm`, () => updateTxnByUser(db(), id, { category_code: "6990" }));
    expect(sent).toEqual([409, `這筆交易剛剛有變動（分類：6200 → 6990）${RELOAD}`]);
    expect(await txn(id)).toMatchObject({ category_code: "6990", review_status: "confirmed" });
  });

  it("what is so already is no stale decision: a 待確認 card another tab confirmed the same way goes, with nothing written", async () => {
    const { id } = await waiting();
    const sent = await sentLate("/review", `/transactions/${id}/confirm`, () => updateTxnByUser(db(), id, { category_code: "6210" }), { category_code: "6210" });
    expect(sent).toEqual([200, ""]);
    expect(await txn(id)).toMatchObject({ category_code: "6210", review_status: "confirmed" });
    expect(await count(`audit_log WHERE entity_id = '${id}' AND actor = 'user'`)).toBe(1);
  });

  it("the 調整 form: another 調整 has moved the 交易 since", async () => {
    const { id } = await waiting({ date: "2026-02-10" });
    await updateTxnByUser(db(), id, { category_code: "6200" });
    await lock("2026-02");
    const adjust = `/transactions/${id}/adjust`;
    const sent = await sentLate(`/transactions/${id}`, adjust, async () => post(adjust, { category_code: "6210", reason: "記錯了" }), { category_code: "6060", reason: "記錯了" });
    expect(sent).toEqual([409, `這筆交易剛剛有變動（分類：6200 → 6210）${RELOAD}`]);
    // Drawn again, it starts from there
    expect((await post(adjust, { ...await fieldsOf(await html(`/transactions/${id}`), adjust), category_code: "6060", reason: "記錯了" })).status).toBe(303);
    expect(await count("transactions WHERE adjusts_txn_id IS NOT NULL")).toBe(4);
  });

  it("the 調整 form: its month was reopened since, and the bank changed the amount", async () => {
    const { id, sync } = await waiting({ date: "2026-02-10" });
    await updateTxnByUser(db(), id, { category_code: "6200" });
    await lock("2026-02");
    const sent = await sentLate(`/transactions/${id}`, `/transactions/${id}/adjust`, async () => {
      await db().prepare("DELETE FROM period_locks").run();
      await sync({ date: "2026-02-10", amount_cents: -240000 });
    }, { category_code: "6210", reason: "記錯了" });
    expect(sent).toEqual([409, `這筆交易剛剛有變動（金額：-$24.00 → -$2,400.00）${RELOAD}`]);
    expect(await txn(id)).toMatchObject({ category_code: "6200", review_status: "needs_review" });
  });

  it("the 交易 page does not write its old 備註 over a newer one", async () => {
    const { id } = await waiting();
    await updateTxnNote(db(), id, "月費");
    const sent = await sentLate(`/transactions/${id}`, `/transactions/${id}/edit`, () => updateTxnNote(db(), id, "三月的月費"));
    expect(sent).toEqual([409, `這筆交易剛剛有變動（備註：月費 → 三月的月費）${RELOAD}`]);
    expect((await txn(id)).note).toBe("三月的月費");
  });
});

describe("the rest of the page after a decision on it", () => {
  it("待確認: the cards a new 規則 filed go with the one it was made on, and one that still waits shows its new 分類", async () => {
    await setSetting(db(), "large_amount_cents", 100000);
    const [one, two, large] = [await waiting(), await waiting(), await waiting({ amount_cents: -200000 })];
    // Nothing to send: another payee's, and one that waits under the same 分類 as before, with what may be picked on it
    const [other, same] = [await waiting({ payee_raw: "Example Store" }), await waiting({ amount_cents: -300000 })];
    await categorise(same.id, "6210", { review: "needs_review", confidence: 0.95 });
    const confirm = `/transactions/${one.id}/confirm`;
    const answer = await (await post(confirm, { ...await fieldsOf(await html("/review"), confirm), category_code: "6210", make_rule: "1" })).text();
    expect(answer).toContain(`<div id="r-${two.id}" hx-swap-oob="delete"></div>`);
    expect(answer).toMatch(new RegExp(`<div class="card" id="r-${large.id}" hx-swap-oob="true">`));
    expect(answer).not.toContain(other.id);
    expect(answer).not.toContain(same.id);
    // The card it was answered with is the one to confirm now
    const next = `/transactions/${large.id}/confirm`;
    expect((await post(next, await fieldsOf(answer, next))).status).toBe(200);
    expect(await txn(large.id)).toMatchObject({ category_code: "6210", review_status: "confirmed" });
  });

  it("待確認: a card confirmed without a 規則 leaves the others alone", async () => {
    const [one] = [await waiting(), await waiting()];
    const confirm = `/transactions/${one.id}/confirm`;
    const { make_rule: _, ...card } = await fieldsOf(await html("/review"), confirm);
    expect(await (await post(confirm, card)).text()).toBe("");
  });

  it("AI 指令: the other open cards about what a card changed show it as it is now, so they can be confirmed next", async () => {
    const { id } = await waiting();
    const { id: other } = await waiting({ payee_raw: "Example Store" });
    const r = await sendMessage(db(), env.BUCKET, scripted({ steps: [
      ["propose_category_change", { txn_id: id, category_code: "6210", reason: "AI" }],
      ["propose_category_change", { txn_id: id, category_code: "6060", reason: "AI" }],
      ["propose_txn_change", { txn_id: id, action: "edit", note: "年費" }],
      ["propose_txn_change", { txn_id: other, action: "confirm" }],
    ] }).agent, { text: "x", files: [] }, TODAY);
    const [first, second, note, another] = r.turn.proposals.map((p) => p.id);
    const confirm = (p: string) => `/command/proposals/${p}/confirm`;
    const answer = await (await post(confirm(first), await fieldsOf(await html(`/command/${r.conversationId}`), confirm(first)))).text();
    expect(answer).toContain(`<form class="card proposal" id="p-${second}" hx-swap-oob="true"`);
    expect(answer).not.toContain(another);
    expect((await post(confirm(second), await fieldsOf(answer, confirm(second)))).status).toBe(200);
    expect(await txn(id)).toMatchObject({ category_code: "6060", review_status: "confirmed" });
    expect((await post(confirm(note), await fieldsOf(await html(`/command/${r.conversationId}`), confirm(note)))).status).toBe(200);
  });

  it("AI 指令: an invoice is kept with its 交易 whatever 分類 that has by now", async () => {
    const { id } = await waiting();
    const file = new File([new TextEncoder().encode("%PDF-1.7\n1 0 obj\n")], "invoice.pdf");
    const r = await sendMessage(db(), env.BUCKET, scripted({ steps: [["propose_receipt", { txn_id: id, file: 1 }]] }).agent, { text: "x", files: [file] }, TODAY);
    const confirm = `/command/proposals/${r.turn.proposals[0].id}/confirm`;
    const open = await fieldsOf(await html(`/command/${r.conversationId}`), confirm);
    await updateTxnByUser(db(), id, { category_code: "6210" });
    expect((await post(confirm, open)).status).toBe(200);
    expect(await count(`receipts WHERE txn_id = '${id}'`)).toBe(1);
  });
});

describe("確認全部有把握的", () => {
  /** Two 有把握 cards: the owner confirmed their payee under 6200 once (確認筆數 1), and the AI is sure of both. */
  async function sure() {
    await setSetting(db(), "ai_trust_min_confirmed", 1);
    await reviewTxn(db(), (await waiting({ date: "2026-03-01" })).id);
    return [await waiting(), await waiting()];
  }
  const all = async () => (await fieldsOf(await html("/review"), "/review/confirm-sure")).items;
  const bulk = async (items: string) => (await post("/review/confirm-sure", { items })).headers.get("Location");

  it("a card whose amount changed since is skipped", async () => {
    const [a, b] = await sure();
    const items = await all();
    await a.sync({ amount_cents: -2500 });
    expect(await bulk(items)).toBe("/review?confirmed=1&skipped=1");
    expect([(await txn(a.id)).review_status, (await txn(b.id)).review_status]).toEqual(["needs_review", "confirmed"]);
  });

  it("a card the owner confirmed by itself since is done, whatever 分類 it got", async () => {
    const [a] = await sure();
    const items = await all();
    // Another 分類 picked on the card: the page's script takes the tick off 「這個對象以後都這樣分」
    const { make_rule: _, ...card } = await fieldsOf(await html("/review"), `/transactions/${a.id}/confirm`);
    await post(`/transactions/${a.id}/confirm`, { ...card, category_code: "6210" });
    expect(await bulk(items)).toBe("/review?confirmed=1");
    expect(await txn(a.id)).toMatchObject({ category_code: "6210", review_status: "confirmed" });
  });
});
