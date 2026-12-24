import { beforeEach, describe, expect, it } from "vitest";
import { commandTools } from "../src/command/tools";
import { inLang, say } from "../src/i18n";
import { upsertSourceTxn } from "../src/ledger/write";
import type { Form } from "../src/lib/form";
import {
  CONDITION_COLUMN_LABEL, NO_CONDITIONS, RULE_CONDITIONS, conditionsFromForm, conditionsMatch, conditionsProblem, describeConditions, describeRule,
  onlyCondition, type Choice, type Condition, type ConditionKey, type Matchable, type RuleConditions, type RuleFacts,
} from "../src/rule-conditions";
import { ruleFromForm, saveRule } from "../src/rules";
import { db, freshDb, src } from "./helpers";

beforeEach(freshDb);

const txn = (over: Partial<Matchable> = {}): Matchable => ({ payee_norm: "GITHUB", description: "GITHUB.COM SUBSCRIPTION", amount_cents: -4900, ...over });
const facts = (over: Partial<RuleFacts> = {}): RuleFacts => ({ counterpartyId: null, kind: null, cardId: null, glCodes: [], stripeProducts: [], ...over });
type Seen = { txn?: Partial<Matchable>; facts?: Partial<RuleFacts> };

/**
 * One row per condition: what the form sends, what is stored, a transaction it takes and one it leaves, and how it
 * reads (with the form's list, when the list names an ID). `given`: what the AI 指令 gives propose_rule to say the same,
 * for a condition it can set. A new condition without a row fails the first test.
 */
const CASES: Record<ConditionKey, { form: Form; given?: Record<string, unknown>; stored: Partial<RuleConditions>; hit: Seen; miss: Seen; reads: string; named?: [Choice[], string] }> = {
  payee: {
    form: { payee_type: "equals", payee_value: " github " }, stored: { payee_type: "equals", payee_value: "GITHUB" },
    given: { payee_type: "equals", payee_value: " github " },
    hit: { txn: { payee_norm: "github" } }, miss: { txn: { payee_norm: "GITHUB SPONSORS" } }, reads: "對象等於「GITHUB」",
  },
  desc: {
    form: { desc_value: "subscription" }, stored: { desc_type: "contains", desc_value: "SUBSCRIPTION" },
    given: { desc_value: "subscription" },
    hit: {}, miss: { txn: { description: "GITHUB.COM" } }, reads: "描述包含「SUBSCRIPTION」",
  },
  gl_code: {
    form: { gl_code: " 500 - Office " }, stored: { gl_code: "500 - Office" },
    given: { gl_code: " 500 - Office " },
    hit: { facts: { glCodes: ["6200 - Software", "500 - OFFICE"] } }, miss: { facts: { glCodes: ["6200 - Software"] } }, reads: "GL code 是「500 - Office」",
  },
  txn_kind: {
    form: { txn_kind: "wireFee" }, stored: { txn_kind: "wireFee" },
    given: { txn_kind: "wireFee" },
    hit: { facts: { kind: "wireFee" } }, miss: { facts: { kind: "outgoingPayment" } }, reads: "交易類型是「wireFee」",
  },
  counterparty: {
    form: { counterparty_id: "cp-1" }, stored: { counterparty_id: "cp-1" },
    hit: { facts: { counterpartyId: "cp-1" } }, miss: { facts: { counterpartyId: "cp-2" } }, reads: "Mercury 對象是「cp-1」",
    named: [[{ value: "cp-1", name: "GitHub", n: 3 }], "Mercury 對象是「GitHub」"],
  },
  card: {
    form: { card_id: "card-aaaa-1111" }, stored: { card_id: "card-aaaa-1111" },
    hit: { facts: { cardId: "card-aaaa-1111" } }, miss: { facts: { cardId: "card-bbbb-2222" } }, reads: "卡片是「卡片 …1111」",
    named: [[{ value: "card-aaaa-1111", name: "Checking・卡片 …1111", n: 1 }], "卡片是「Checking・卡片 …1111」"],
  },
  stripe_product: {
    // A payment of more than one product is not "of" any one of them
    form: { stripe_product_id: "prod_test_tee" }, stored: { stripe_product_id: "prod_test_tee" },
    given: { stripe_product: "example tee" },
    hit: { facts: { stripeProducts: ["prod_test_tee"] } }, miss: { facts: { stripeProducts: ["prod_test_tee", "prod_test_mug"] } }, reads: "Stripe 商品是「prod_test_tee」",
    named: [[{ value: "prod_test_tee", name: "Example Tee", n: 2 }], "Stripe 商品是「Example Tee」"],
  },
  direction: {
    form: { direction: "out" }, stored: { direction: "out" },
    given: { direction: "out" },
    hit: {}, miss: { txn: { amount_cents: 4900 } }, reads: "方向是流出",
  },
  amount: {
    form: { amount_min: "10", amount_max: "$50.00" }, stored: { amount_min_cents: 1000, amount_max_cents: 5000 },
    given: { amount_min_cents: 1000, amount_max_cents: 5000 },
    hit: { txn: { amount_cents: 4900 } }, miss: { txn: { amount_cents: -5001 } }, reads: "金額在 $10.00 到 $50.00 之間",
  },
};

describe("規則的條件", () => {
  it("every condition has a row in this table", () => {
    expect(Object.keys(CASES)).toEqual(Object.keys(RULE_CONDITIONS));
  });

  for (const [key, c] of Object.entries(CASES) as [ConditionKey, (typeof CASES)[ConditionKey]][]) {
    it(`${key}: read from the form, matched, described`, () => {
      const r = conditionsFromForm(c.form);
      expect(r).toEqual({ ...NO_CONDITIONS, ...c.stored });
      // 方向 and 金額範圍 only narrow: give them a 對象 that every transaction here has.
      const rule = RULE_CONDITIONS[key].narrowsOnly ? { ...r, payee_type: "contains" as const, payee_value: "GIT" } : r;
      expect(conditionsMatch(rule, txn(c.hit.txn), facts(c.hit.facts))).toBe(true);
      expect(conditionsMatch(rule, txn(c.miss.txn), facts(c.miss.facts))).toBe(false);
      expect(describeConditions(r)).toEqual([c.reads]);
      if (c.named) expect(describeConditions(r, { ...emptyChoices(), [key]: c.named[0] })).toEqual([c.named[1]]);
      expect(onlyCondition(r)).toBe(key);
    });
  }

  it("the conditions own every condition column of `rules`, each once, and 紀錄 has a label for each", async () => {
    const { results } = await db().prepare("PRAGMA table_info(rules)").all<{ name: string }>();
    const own = ["id", "priority", "category_code", "auto_confirm", "active", "hit_count", "created_at"];
    const columns = Object.values(RULE_CONDITIONS).flatMap((c) => Object.keys(c.columns));
    expect(new Set(columns).size).toBe(columns.length);
    expect(columns.sort()).toEqual(results.map((r) => r.name).filter((n) => !own.includes(n)).sort());
    expect(columns.sort()).toEqual(Object.keys(NO_CONDITIONS).sort());
    for (const k of columns) expect(CONDITION_COLUMN_LABEL[k as keyof RuleConditions], k).toBeTruthy();
    expect(Object.keys(CONDITION_COLUMN_LABEL).sort()).toEqual(columns.sort());
    expect([CONDITION_COLUMN_LABEL.amount_min_cents, CONDITION_COLUMN_LABEL.amount_max_cents].map((l) => say(l))).toEqual(["金額下限", "金額上限"]);
  });

  it("a 規則 reads whole, 方向 and 金額範圍 included", () => {
    const r = { ...NO_CONDITIONS, payee_type: "equals" as const, payee_value: "GITHUB", direction: "out" as const, amount_max_cents: 5000 };
    expect(describeRule(r)).toBe("對象等於「GITHUB」，且 方向是流出，且 金額不超過 $50.00");
    expect(describeConditions({ ...NO_CONDITIONS, amount_min_cents: 1000 })).toEqual(["金額至少 $10.00"]);
    expect(onlyCondition(r)).toBeNull();
  });

  it("in English a 規則 is one sentence, with one capital at its start", () => {
    const [desc, card] = [{ desc_type: "contains" as const, desc_value: "PLAN" }, { card_id: "c-1111" }];
    const english = (r: Partial<RuleConditions>) => inLang("en", () => describeRule({ ...NO_CONDITIONS, ...r }));
    expect(english({ payee_type: "equals", payee_value: "GITHUB", ...desc, ...card, direction: "out" })).toBe("Payee equals “GITHUB” and description contains “PLAN” and card is “Card …1111” and direction is money out");
    expect(english({ ...desc, gl_code: "6200" })).toBe("Description contains “PLAN” and GL code is “6200”");
    expect(english({ txn_kind: "outgoingPayment", ...card })).toBe("Transaction type is “outgoingPayment” and card is “Card …1111”");
  });

  it("a 規則 needs a condition that picks transactions out: 方向 and 金額範圍 alone match nothing and are not saved", () => {
    const narrow = { ...NO_CONDITIONS, direction: "out" as const, amount_max_cents: 5000 };
    expect(conditionsMatch(narrow, txn(), facts())).toBe(false);
    expect(conditionsProblem(narrow)?.message).toBe("至少要設一個條件：對象、描述、GL code、交易類型、Mercury 對象、卡片或 Stripe 商品");
    expect(conditionsProblem({ ...narrow, payee_type: "contains", payee_value: "GIT", amount_min_cents: 6000 })?.message).toBe("金額下限不能大於上限");
    expect(conditionsProblem({ ...narrow, payee_type: "contains", payee_value: "GIT" })).toBeNull();
  });

  it("Stripe 商品 holds only for a payment that has a product, every product of it that one", () => {
    const r = { ...NO_CONDITIONS, stripe_product_id: "prod_test_tee" };
    expect(conditionsMatch(r, txn(), facts({ stripeProducts: ["prod_test_tee", "prod_test_tee"] }))).toBe(true);
    expect(conditionsMatch(r, txn(), facts({ stripeProducts: [] }))).toBe(false);
    expect(conditionsMatch(r, txn(), facts({ stripeProducts: ["prod_test_mug"] }))).toBe(false);
  });

  it("the form's values a condition cannot take", () => {
    expect(() => conditionsFromForm({ payee_value: "x", payee_type: "regex" })).toThrow("包含或等於");
    expect(() => conditionsFromForm({ payee_value: "x".repeat(201) })).toThrow("對象最多 200 字");
    expect(() => conditionsFromForm({ direction: "sideways" })).toThrow("方向");
    expect(() => conditionsFromForm({ amount_min: "abc" })).toThrow("金額");
    expect(() => conditionsFromForm({ amount_max: "-5" })).toThrow("金額");
    // The match type of an empty text box is not read.
    expect(conditionsFromForm({ payee_type: "regex", payee_value: " " })).toEqual(NO_CONDITIONS);
  });
});

describe("規則的條件, as the AI 指令 gives and sees them", () => {
  const TODAY = "2026-03-20";
  const ROWS = Object.entries(CASES) as [ConditionKey, (typeof CASES)[ConditionKey]][];
  const labels = (offered: boolean) => ROWS.filter(([, c]) => !!c.given === offered).map(([k]) => say(RULE_CONDITIONS[k].label));
  const aiPart = (key: ConditionKey) => (RULE_CONDITIONS[key] as Condition).ai;
  /** The rest of the 規則, given in the same fields by the form and by the AI: another condition, since 方向 and 金額範圍 only narrow. */
  const rest = (key: ConditionKey) => ({ ...(key === "desc" ? { payee_value: "example" } : { desc_value: "example" }), category_code: "6200" });
  /** What takes a condition off, as propose_rule_edit's description says: an empty text, a null amount. */
  const off = (given: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(given).filter(([k]) => !k.endsWith("_type")).map(([k, v]) => [k, typeof v === "number" ? null : ""]));

  /** The tools of one answer, each called as the AI calls it, and the 提案 they make. */
  function answer() {
    const { tools, proposals } = commandTools(db(), { today: TODAY });
    const tool = (name: string) => tools.find((t) => t.name === name)!;
    return { tool, proposals, call: async (name: string, input: object = {}) => JSON.parse(await tool(name).run(tool(name).input.parse(input))) };
  }

  /** 交易 that carry the values in CASES, so the lists have their names. */
  async function onLedger() {
    const mercury = { kind: "wireFee", counterpartyId: "cp-1", counterpartyName: "GitHub", cardId: "card-aaaa-1111", generalLedgerCodeName: "500 - Office" };
    const stripe = { part: "gross", products: [{ id: "prod_test_tee", name: "Example Tee" }] };
    await upsertSourceTxn(db(), src({ raw_json: JSON.stringify(mercury) }));
    await upsertSourceTxn(db(), src({ source: "stripe", raw_json: JSON.stringify(stripe) }));
  }

  it("the rows of the conditions with an AI part, and only those, say what the AI gives", () => {
    expect(ROWS.filter(([, c]) => c.given).map(([k]) => k)).toEqual(ROWS.filter(([k]) => aiPart(k)).map(([k]) => k));
  });

  it("propose_rule names every condition the AI can give, in the system prompt and in its description", () => {
    const t = answer().tool("propose_rule");
    // Those it cannot give are taken out first: 對象 is not named by Mercury 對象
    const unnamed = (text: string) => labels(true).filter((l) => !labels(false).reduce((s, x) => s.replaceAll(x, ""), text).includes(l));
    expect({ promptLine: unnamed(t.promptLine), description: unnamed(t.description) }).toEqual({ promptLine: [], description: [] });
  });

  for (const [key, c] of ROWS.filter(([, x]) => x.given)) {
    it(`${key}: what the AI gives makes the 規則 the page's form makes, and list_rules shows it back`, async () => {
      await onLedger();
      const { tool, call, proposals } = answer();
      const [rule, without] = [ruleFromForm({ ...rest(key), ...c.form }), ruleFromForm(rest(key))];
      expect(await call("propose_rule", { ...rest(key), ...c.given, auto_confirm: false })).toMatchObject({ ok: true });
      expect(proposals).toEqual([{ kind: "rule_add", label: "P1", rule }]);

      // On a 規則 that is there: added to it, then taken off
      const id = await saveRule(db(), without);
      expect(await call("propose_rule_edit", { id, ...c.given })).toMatchObject({ ok: true });
      expect(proposals[1]).toMatchObject({ kind: "rule_edit", rule_id: id, changes: c.stored });
      await saveRule(db(), rule, id);
      expect(await call("propose_rule_edit", { id, ...off(c.given!) })).toMatchObject({ ok: true });
      expect({ ...rule, ...(proposals[2] as { changes?: object }).changes }).toEqual(without);

      const seen = await call("list_rules");
      const sentence = c.named?.[1] ?? c.reads;
      expect(seen.rules[0].conditions).toContain(sentence);
      const list = aiPart(key)!.list;
      if (!list) return;
      expect(tool("list_rules").description).toContain(`${list.name} 是${list.about}`);
      expect(seen[list.name].map((x: Record<string, string>) => sentence.includes(`「${x[list.item]}」`))).toEqual([true]);
    });
  }

  for (const [key, c] of ROWS.filter(([, x]) => !x.given)) {
    it(`${key}: the AI cannot set it, and propose_rule says so`, async () => {
      await onLedger();
      const { tool, call, proposals } = answer();
      const without = ruleFromForm(rest(key));
      const tried = { ...c.stored, ...c.form };
      expect(await call("propose_rule", { ...rest(key), ...tried, auto_confirm: false })).toMatchObject({ ok: true });
      expect(proposals).toEqual([{ kind: "rule_add", label: "P1", rule: without }]);
      expect(await call("propose_rule_edit", { id: await saveRule(db(), without), ...tried })).toEqual({ error: "沒有要改的欄位" });

      const label = say(RULE_CONDITIONS[key].label);
      const { promptLine, description } = tool("propose_rule");
      expect(promptLine).not.toContain(label);
      expect(description.split("。").filter((s) => s.includes(label))).toEqual([expect.stringMatching(/條件你不能設，負責人可以在卡片上選$/)]);
    });
  }
});

const emptyChoices = () => Object.fromEntries(Object.keys(RULE_CONDITIONS).map((k) => [k, []])) as unknown as Record<ConditionKey, Choice[]>;
