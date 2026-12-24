// One policy over every 提案 kind: a kind answers its state now (a problem, already so, what it would do), and
// the 提案 module derives from it the three reactions: the propose tool's refusal, the card's warnings and the refusal
// of a card gone stale. Each row makes a 提案, makes it so already meanwhile, and checks all three.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { editOf, getCategory, updateCategory } from "../src/categories";
import { getProposal } from "../src/command/proposals";
import { commandTools } from "../src/command/tools";
import { addCustomDeadline, completeDeadline, setDeadlineCategory } from "../src/deadlines";
import { confirmTxn, getTxn, updateTxnNote, upsertSourceTxn, type Txn } from "../src/ledger/write";
import { NO_CONDITIONS } from "../src/rule-conditions";
import { mapGlCode, ruleForm, saveRule, setRuleActive, type RuleInput } from "../src/rules";
import { categorise, db, freshDb, html, lock, post, scripted, sendMessage, src } from "./helpers";

beforeEach(freshDb);

const TODAY = "2026-03-20";
type Tools = ReturnType<typeof commandTools>["tools"];
const call = async (tools: Tools, name: string, input: unknown) => {
  const t = tools.find((x) => x.name === name)!;
  return JSON.parse(await t.run(t.input.parse(input)));
};
async function proposed(step: [string, unknown]) {
  const r = await sendMessage(db(), env.BUCKET, scripted({ steps: [step] }).agent, { text: "x", files: [] }, TODAY);
  return { conversationId: r.conversationId, p: r.turn.proposals[0] };
}
async function waiting(): Promise<Txn> {
  const t = await upsertSourceTxn(db(), src({ payee_raw: "Example Host", amount_cents: -2400 }));
  await categorise(t.id, "6200", { review: "needs_review", confidence: 0.6 });
  return (await getTxn(db(), t.id))!;
}
const reminder = () => addCustomDeadline(db(), { title: "網域續約", due_date: "2026-05-01", repeat_months: 0, category: "renewal", note: "" }, TODAY);
const GITHUB: RuleInput = { ...NO_CONDITIONS, priority: 100, payee_type: "equals", payee_value: "GITHUB", category_code: "6200", auto_confirm: 1 };

/**
 * A 提案 that can be made, and what makes it so already: the tool and its input, the card's fields as the owner sends
 * them, the words of "already so", and how the stale card's refusal names the thing.
 */
interface Row {
  kind: string;
  make: () => Promise<{ tool: string; input: Record<string, unknown>; form: Record<string, string>; already: () => Promise<unknown> }>;
  words: string;
  subject: string;
}
const ROWS: Row[] = [
  { kind: "reminder_complete", words: "已經完成了", subject: "", make: async () => {
    const id = await reminder();
    return { tool: "propose_reminder_change", input: { id, action: "complete" }, form: {}, already: () => completeDeadline(db(), id, TODAY) };
  } },
  { kind: "reminder_category", words: "已經是「報稅」了", subject: "", make: async () => {
    const id = await reminder();
    return { tool: "propose_reminder_change", input: { id, action: "category", category: "tax" }, form: { category: "tax" }, already: () => setDeadlineCategory(db(), id, "tax") };
  } },
  { kind: "coa_edit", words: "已經是這樣了", subject: "會計科目", make: async () => {
    const c = (await getCategory(db(), "6120"))!;
    const form = { name: "客戶餐費", description: c.description, irs_ref: c.irs_ref ?? "", sort_order: String(c.sort_order), active: "1", always_review: c.always_review ? "1" : "" };
    return { tool: "propose_coa_edit", input: { code: "6120", name: "客戶餐費" }, form, already: () => updateCategory(db(), "6120", { ...editOf(c), name: "客戶餐費" }) };
  } },
  { kind: "rule_edit", words: "已經是這樣了", subject: "規則", make: async () => {
    const id = await saveRule(db(), GITHUB);
    return { tool: "propose_rule_edit", input: { id, category_code: "6210" }, form: ruleForm({ ...GITHUB, category_code: "6210" }), already: () => saveRule(db(), { ...GITHUB, category_code: "6210" }, id) };
  } },
  { kind: "rule_disable", words: "已經停用了", subject: "規則", make: async () => {
    const id = await saveRule(db(), GITHUB);
    return { tool: "propose_rule_switch", input: { id, active: false }, form: {}, already: () => setRuleActive(db(), id, false) };
  } },
  { kind: "rule_gl", words: "已經是這樣了", subject: "GL code 對照", make: async () => {
    await upsertSourceTxn(db(), src({ payee_raw: "Example Office Store", raw_json: JSON.stringify({ kind: "outgoingPayment", generalLedgerCodeName: "500 - Office" }) }));
    return { tool: "propose_gl_mapping", input: { gl_code: "500 - Office", category_code: "6060" }, form: { category_code: "6060" }, already: () => mapGlCode(db(), "500 - Office", "6060") };
  } },
  { kind: "txn_confirm", words: "這筆交易已經確認過了（分類 6200）", subject: "", make: async () => {
    const t = await waiting();
    return { tool: "propose_txn_change", input: { txn_id: t.id, action: "confirm" }, form: { category_code: "6200" }, already: () => confirmTxn(db(), t.id) };
  } },
  { kind: "txn_edit", words: "備註已經是這樣了", subject: "", make: async () => {
    const t = await waiting();
    return { tool: "propose_txn_change", input: { txn_id: t.id, action: "edit", note: "年費" }, form: { note: "年費" }, already: () => updateTxnNote(db(), t.id, "年費") };
  } },
];

describe("a 提案 that is so already: one answer, three reactions", () => {
  it.each(ROWS)("$kind: the tool refuses it, its card says so, and a stale card is refused", async ({ kind, make, words, subject }) => {
    const { tool, input, form, already } = await make();
    const { conversationId, p } = await proposed([tool, input]);
    expect(p.kind).toBe(kind);
    await already();
    expect(await call(commandTools(db(), { today: TODAY }).tools, tool, input)).toEqual({ error: words });
    expect(await html(`/command/${conversationId}`)).toContain(`${words}，確認不會有變更`);
    const res = await post(`/command/proposals/${p.id}/confirm`, form);
    expect([res.status, await res.text()]).toEqual([409, `${subject}${words}，沒有變更`]);
    expect((await getProposal(db(), p.id))!.status).toBe("open");
  });
});

describe("a closed month is a warning, not a refusal: the owner can reopen it first", () => {
  const rows = [
    {
      kind: "owner_paid",
      make: async () => {
        await lock("2026-02");
        return { tool: "propose_owner_paid_expense", input: { txn_date: "2026-02-10", amount_cents: 9600, payee: "Example Notes", category_code: "6200" }, warning: "2026-02 已關帳，不能新增交易到這個月，確認時會失敗；要先解除關帳" };
      },
    },
    {
      kind: "txn_confirm",
      make: async () => {
        const t = await waiting();
        await lock("2026-03");
        return { tool: "propose_txn_change", input: { txn_id: t.id, action: "confirm" }, warning: "2026-03 已關帳，不能確認，確認時會失敗；要先解除關帳" };
      },
    },
  ];
  it.each(rows)("$kind: proposed with the warning, which its card shows", async ({ make }) => {
    const { tool, input, warning } = await make();
    expect(await call(commandTools(db(), { today: TODAY }).tools, tool, input)).toMatchObject({ ok: true, warnings: [warning] });
    const { conversationId } = await proposed([tool, input]);
    expect(await html(`/command/${conversationId}`)).toContain(warning);
  });
});
