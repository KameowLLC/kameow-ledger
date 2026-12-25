// A decision is about what the page showed. A page left open sends back what it showed of the thing it decides on, and one
// the thing has moved away from since (the sync, another tab, a 規則) writes nothing and says what changed.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { alertOpen, eventHappened } from "../src/alerts";
import { editOf, getCategory, updateCategory } from "../src/categories";
import { getProposal } from "../src/command/proposals";
import { addCustomDeadline, checkDeadlines, getDeadline, setDeadlineCategory } from "../src/deadlines";
import { inLang, type Lang } from "../src/i18n";
import { reviewTxn } from "../src/ledger/review";
import { createManualTxn, getTxn, updateTxnByUser, updateTxnNote, upsertSourceTxn, type SourceTxn } from "../src/ledger/write";
import { NO_CONDITIONS } from "../src/rule-conditions";
import { getRule, mapGlCode, removeRule, saveRule, setRuleActive, type RuleInput } from "../src/rules";
import { getSettings, saveSettings } from "../src/settings";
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
    return { step: ["propose_reminder_change", { id, action: "complete" }], meanwhile: () => setDeadlineCategory(db(), id, "tax"), says: "這個提醒事項剛剛有變動（類別：續約 → 報稅）", as: async () => (await getDeadline(db(), id))!.done_at };
  } },
  { kind: "coa_edit", make: async () => {
    const c = (await getCategory(db(), "6120"))!;
    return { step: ["propose_coa_edit", { code: "6120", name: "客戶餐費" }], meanwhile: () => updateCategory(db(), "6120", { ...editOf(c), description: "和客戶吃飯。" }), says: `這個會計科目剛剛有變動（說明：${c.description} → 和客戶吃飯。）`, as: async () => editOf((await getCategory(db(), "6120"))!) };
  } },
  { kind: "rule_edit", make: async () => {
    const id = await saveRule(db(), GITHUB);
    return { step: ["propose_rule_edit", { id, category_code: "6210" }], meanwhile: () => saveRule(db(), { ...GITHUB, priority: 20 }, id), says: "這條規則剛剛有變動（優先順序：100 → 20）", as: async () => getRule(db(), id) };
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

/** The 提案 cards of one message, each confirmed with what the page showed when it was drawn. */
async function cardsOf(...steps: [string, unknown][]) {
  const file = new File([new TextEncoder().encode("%PDF-1.7\n1 0 obj\n")], "invoice.pdf");
  const r = await sendMessage(db(), env.BUCKET, scripted({ steps }).agent, { text: "x", files: [file] }, TODAY);
  const page = await html(`/command/${r.conversationId}`);
  return Promise.all(r.turn.proposals.map(async (p) => {
    const to = `/command/proposals/${p.id}/confirm`;
    const open = await fieldsOf(page, to);
    return async (over: Record<string, string> = {}) => {
      const res = await post(to, { ...open, ...over });
      return [res.status, res.status === 200 ? "" : await res.text()];
    };
  }));
}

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

  it("確認交易, 改分類 and 附收據 are about the payee the card shows", async () => {
    const { id, sync } = await waiting();
    const cards = await cardsOf(
      ["propose_txn_change", { txn_id: id, action: "confirm" }],
      ["propose_category_change", { txn_id: id, category_code: "6210", reason: "AI" }],
      ["propose_receipt", { txn_id: id, file: 1 }],
    );
    await sync({ payee_raw: "Another Payee" });
    for (const confirm of cards) expect(await confirm()).toEqual([409, `這筆交易剛剛有變動（對象：Example Host → Another Payee）${RELOAD}`]);
    expect(await txn(id)).toMatchObject({ category_code: "6200", review_status: "needs_review" });
    expect(await count("receipts")).toBe(0);
  });

  it("a 改分類 card drawn before its month was closed does not record a 調整 it never spoke of", async () => {
    const { id } = await waiting();
    const [confirm] = await cardsOf(["propose_category_change", { txn_id: id, category_code: "6210", reason: "AI" }]);
    await reviewTxn(db(), id);
    await lock("2026-03");
    expect(await confirm()).toEqual([409, `這筆交易剛剛有變動（月份已關帳：否 → 是）${RELOAD}`]);
    expect(await count("transactions")).toBe(1);
  });

  it("a card for what is so already says what else changed: a 確認 is of the 分類 it shows", async () => {
    const { id } = await waiting();
    const [confirm] = await cardsOf(["propose_txn_change", { txn_id: id, action: "confirm" }]);
    await updateTxnByUser(db(), id, { category_code: "6990" });
    expect(await confirm()).toEqual([409, "這筆交易已經確認過了（分類 6990），沒有變更"]);
  });

  it("a card whose 規則 is gone says so, not what its fields lack", async () => {
    const rule = await saveRule(db(), GITHUB);
    const [confirm] = await cardsOf(["propose_rule_edit", { id: rule, category_code: "6210" }]);
    await removeRule(db(), rule);
    expect(await confirm()).toEqual([404, "找不到這條規則"]);
    expect(await confirm({ category_code: "", payee_value: "" })).toEqual([404, "找不到這條規則"]);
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

/** `page`'s form to `action`, drawn before `meanwhile` and sent after it. */
async function sentLate(page: string, action: string, meanwhile: () => Promise<unknown>, over: Record<string, string> = {}) {
  const open = await fieldsOf(await html(page), action);
  await meanwhile();
  const res = await post(action, { ...open, ...over });
  return [res.status, await res.text()];
}

describe("a page left open", () => {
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

  it("a 待確認 card, the 交易 page and the 交易 list are about the payee they show, and so is the 規則 made there", async () => {
    const { id, sync } = await waiting();
    const other = await waiting({ payee_raw: "Another Payee", amount_cents: -99900 });
    const names = (was: string, now: string) => [409, `這筆交易剛剛有變動（對象：${was} → ${now}）${RELOAD}`];
    expect(await sentLate("/review", `/transactions/${id}/confirm`, () => sync({ payee_raw: "Another Payee" }), { make_rule: "1" })).toEqual(names("Example Host", "Another Payee"));
    expect(await sentLate(`/transactions/${id}`, `/transactions/${id}/edit`, () => sync({ payee_raw: "Third Payee" }), { make_rule: "1" })).toEqual(names("Another Payee", "Third Payee"));
    expect(await sentLate("/transactions", `/transactions/${id}/category`, () => sync({ payee_raw: "Example Host" }), { category_code: "6210" })).toEqual(names("Third Payee", "Example Host"));
    expect([await count("rules"), (await txn(other.id)).review_status]).toEqual([0, "needs_review"]);
  });

  it("a card that needs no 確認 any more still makes no 規則 for a payee it never showed", async () => {
    const { id, sync } = await waiting();
    const sent = await sentLate("/review", `/transactions/${id}/confirm`, async () => {
      await updateTxnByUser(db(), id, { category_code: "6210" });
      await sync({ payee_raw: "Another Payee" });
    }, { category_code: "6210", make_rule: "1" });
    expect(sent).toEqual([409, `這筆交易剛剛有變動（對象：Example Host → Another Payee）${RELOAD}`]);
    expect(await count("rules")).toBe(0);
  });

  it("作廢 is of the 交易 the page shows", async () => {
    const owner = (await one<{ id: string }>("SELECT id FROM money_accounts WHERE kind = 'owner' AND source = 'manual'"))!.id;
    const t = await createManualTxn(db(), { account_id: owner, txn_date: "2026-03-10", amount_cents: -9600, payee: "Example Store", category_code: "6060" }, TODAY);
    const sent = () => sentLate(`/transactions/${t.id}`, `/transactions/${t.id}/edit`, () => updateTxnByUser(db(), t.id, { category_code: "6200" }));
    const open = await fieldsOf(await html(`/transactions/${t.id}`), `/transactions/${t.id}/edit`);
    await sent();
    const res = await post(`/transactions/${t.id}/void`, open);
    expect([res.status, await res.text()]).toEqual([409, `這筆交易剛剛有變動（分類：6060 → 6200）${RELOAD}`]);
    expect((await txn(t.id)).status).toBe("posted");
  });

  it("規則: 停用 pressed twice, on two pages, leaves it off; 編輯 and 刪除 are of the 規則 the page shows", async () => {
    const id = await saveRule(db(), GITHUB);
    const active = async () => (await getRule(db(), id))!.active;
    expect((await sentLate("/rules", `/rules/${id}/active`, () => setRuleActive(db(), id, false)))[0]).toBe(303);
    expect(await active()).toBe(0);
    expect((await sentLate("/rules", `/rules/${id}/active`, () => setRuleActive(db(), id, true)))[0]).toBe(303);
    expect(await active()).toBe(1);
    const moved = (to: string) => () => saveRule(db(), { ...GITHUB, category_code: to }, id);
    const says = (was: string, now: string) => [409, `這條規則剛剛有變動（分類：${was} → ${now}）${RELOAD}`];
    expect(await sentLate("/rules", `/rules/${id}`, moved("6990"), { priority: "50" })).toEqual(says("6200", "6990"));
    expect(await sentLate("/rules", `/rules/${id}/active`, moved("6210"))).toEqual(says("6990", "6210"));
    const open = await fieldsOf(await html("/rules"), `/rules/${id}`);
    await moved("6060")();
    const res = await post(`/rules/${id}/delete`, open);
    expect([res.status, await res.text()]).toEqual(says("6210", "6060"));
    expect(await getRule(db(), id)).toMatchObject({ category_code: "6060", priority: 100, active: 1 });
  });

  it("GL code 對照: a line another tab mapped since is not mapped back", async () => {
    await upsertSourceTxn(db(), src({ payee_raw: "Example Office Store", raw_json: JSON.stringify({ kind: "outgoingPayment", generalLedgerCodeName: "500 - Office" }) }));
    const sent = await sentLate("/rules", "/rules/gl", () => mapGlCode(db(), "500 - Office", "6990"), { category_code: "6200" });
    expect(sent).toEqual([409, `這條規則剛剛有變動（分類：（空） → 6990）${RELOAD}`]);
    expect(await sentLate("/rules", "/rules/gl", () => mapGlCode(db(), "500 - Office", null), { category_code: "6200" })).toEqual([409, `這條規則剛剛有變動（分類：6990 → （空））${RELOAD}`]);
    expect(await count("rules WHERE active = 1")).toBe(0);
  });

  it("會計科目 and 設定: what another tab saved since is not saved over", async () => {
    const c = (await getCategory(db(), "6120"))!;
    const cat = await sentLate("/categories", "/categories/6120", () => updateCategory(db(), "6120", { ...editOf(c), description: "和客戶吃飯。" }), { sort_order: "311" });
    expect(cat).toEqual([409, `這個會計科目剛剛有變動（說明：${c.description} → 和客戶吃飯。）${RELOAD}`]);
    expect(await getCategory(db(), "6120")).toMatchObject({ description: "和客戶吃飯。", sort_order: c.sort_order });

    const set = await sentLate("/settings", "/settings", () => saveSettings(db(), { large_amount_cents: 900000 }, { today: TODAY }), { company_name: "Example LLC" });
    expect(set).toEqual([409, `設定剛剛有變動（大額門檻：$5,000.00 → $9,000.00）${RELOAD}`]);
    expect(await getSettings(db())).toMatchObject({ large_amount_cents: 900000, company_name: "" });
  });

  it("已處理 ends the 警示 the page shows, not what it says by now", async () => {
    const { id } = await waiting();
    await eventHappened(db(), "locked_change", id, "金額 $24.00 → $30.00");
    const alert = (await one<{ id: string }>("SELECT id FROM alerts WHERE kind = 'locked_change'"))!.id;
    const sent = await sentLate("/", `/alerts/${alert}/resolve`, () => eventHappened(db(), "locked_change", id, "金額 $24.00 → $3,000.00"));
    expect(sent).toEqual([409, `這個警示剛剛有變動（訊息：金額 $24.00 → $30.00 → 金額 $24.00 → $3,000.00）${RELOAD}`]);
    expect(await alertOpen(db(), "locked_change", id)).toBe(true);
    expect((await sentLate("/", `/alerts/${alert}/resolve`, async () => {}))[0]).toBe(200);
    expect(await alertOpen(db(), "locked_change", id)).toBe(false);
  });

  it("a long 備註 that changed at its end: the refusal shows where", async () => {
    const { id } = await waiting();
    const long = "這筆是三月份的主機費用，".repeat(8);
    await updateTxnNote(db(), id, `${long}付款人是甲`);
    const [status, says] = await sentLate(`/transactions/${id}`, `/transactions/${id}/edit`, () => updateTxnNote(db(), id, `${long}付款人是乙`));
    expect(status).toBe(409);
    expect(says).toMatch(/（備註：….*付款人是甲 → ….*付款人是乙）/);
    expect((says as string).length).toBeLessThan(120);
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

describe("a page left open while the owner switched the language", () => {
  const speak = (language: Lang) => saveSettings(db(), { language }, { today: TODAY });
  const stored6120 = () => one("SELECT name, description, irs_ref, sort_order FROM categories WHERE code = '6120'");

  describe.each<[Lang, Lang]>([["zh-Hant", "en"], ["en", "zh-Hant"]])("from %s to %s: nothing it shows has changed", (from, to) => {
    beforeEach(() => speak(from));

    it("會計科目: saved, and the texts left alone stay the program's, to read in either", async () => {
      const before = await stored6120();
      expect(await sentLate("/categories", "/categories/6120", () => speak(to), { sort_order: "311" })).toEqual([303, ""]);
      expect(await stored6120()).toEqual({ ...before, sort_order: 311 });
    });

    it("會計科目: the name it has in the other language is a new name, given on the page or by a 提案", async () => {
      const [name, description] = await inLang(to, async () => { const c = (await getCategory(db(), "6120"))!; return [c.name, c.description]; });
      const both = () => Promise.all([from, to].map((l) => inLang(l, async () => { const c = (await getCategory(db(), "6120"))!; return [c.name, c.description]; })));
      const [card] = await inLang(from, () => cardsOf(["propose_coa_edit", { code: "6120", name }]));
      expect(await card()).toEqual([200, ""]);
      expect((await both()).map((c) => c[0])).toEqual([name, name]);
      expect(await sentLate("/categories", "/categories/6120", async () => {}, { description })).toEqual([303, ""]);
      expect(await both()).toEqual([[name, description], [name, description]]);
    });

    it("設定: saved, in the language it was switched to", async () => {
      expect(await sentLate("/settings", "/settings", () => speak(to), { reminder_days: "45" })).toEqual([303, ""]);
      expect(await getSettings(db())).toMatchObject({ reminder_days: 45, language: to });
    });

    it("警示: 已處理", async () => {
      const { id, sync } = await waiting();
      await reviewTxn(db(), id);
      await sync({ amount_cents: -2500 });
      const alert = (await one<{ id: string }>("SELECT id FROM alerts WHERE kind = 'amount_changed'"))!.id;
      expect(await sentLate("/", `/alerts/${alert}/resolve`, () => speak(to))).toEqual([200, ""]);
      expect(await alertOpen(db(), "amount_changed", id)).toBe(false);
    });

    it("AI 指令: the 會計科目 and the 提醒事項 cards", async () => {
      await setSetting(db(), "formation_date", "2025-01-15");
      await inLang(from, () => checkDeadlines(db(), TODAY));
      const { id } = (await one<{ id: string }>("SELECT id FROM deadlines WHERE kind = 'form_5472' AND done_at IS NULL ORDER BY due_date"))!;
      const before = await stored6120();
      const [coa, reminder] = await inLang(from, () => cardsOf(["propose_coa_edit", { code: "6120", sort_order: 311 }], ["propose_reminder_change", { id, action: "extend" }]));
      await speak(to);
      expect([await coa(), await reminder()]).toEqual([[200, ""], [200, ""]]);
      expect(await stored6120()).toEqual({ ...before, sort_order: 311 });
    });
  });

  it("what did change is said in the language of now, whatever it was drawn in", async () => {
    const c = (await getCategory(db(), "6120"))!;
    const sent = await sentLate("/categories", "/categories/6120", async () => {
      await updateCategory(db(), "6120", { ...editOf(c), name: "Client meals" });
      await speak("en");
    });
    expect(sent).toEqual([409, "This category changed a moment ago (Name: Business meals → Client meals), so nothing was saved. Reload the page and look again"]);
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

  it("a card whose payee changed since is skipped, also when the new one has the same history", async () => {
    const [a] = await sure();
    const items = await all();
    await reviewTxn(db(), (await waiting({ payee_raw: "Another Payee" })).id);
    await a.sync({ payee_raw: "Another Payee" });
    expect(await bulk(items)).toBe("/review?confirmed=1&skipped=1");
    expect((await txn(a.id)).review_status).toBe("needs_review");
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
