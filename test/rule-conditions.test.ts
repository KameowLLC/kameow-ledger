import { beforeEach, describe, expect, it } from "vitest";
import { commandTools } from "../src/command/tools";
import type { Form } from "../src/lib/form";
import {
  CONDITION_COLUMN_LABEL, NO_CONDITIONS, RULE_CONDITIONS, checkConditions, conditionsFromForm, conditionsMatch, describeConditions, describeRule,
  onlyCondition, type Choice, type ConditionKey, type Matchable, type RuleConditions, type RuleFacts,
} from "../src/rule-conditions";
import { db, freshDb } from "./helpers";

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
    expect([CONDITION_COLUMN_LABEL.amount_min_cents, CONDITION_COLUMN_LABEL.amount_max_cents]).toEqual(["金額下限", "金額上限"]);
  });

  it("a 規則 reads whole, 方向 and 金額範圍 included", () => {
    const r = { ...NO_CONDITIONS, payee_type: "equals" as const, payee_value: "GITHUB", direction: "out" as const, amount_max_cents: 5000 };
    expect(describeRule(r)).toBe("對象等於「GITHUB」，且 方向是流出，且 金額不超過 $50.00");
    expect(describeConditions({ ...NO_CONDITIONS, amount_min_cents: 1000 })).toEqual(["金額至少 $10.00"]);
    expect(onlyCondition(r)).toBeNull();
  });

  it("a 規則 needs a condition that picks transactions out: 方向 and 金額範圍 alone match nothing and are not saved", () => {
    const narrow = { ...NO_CONDITIONS, direction: "out" as const, amount_max_cents: 5000 };
    expect(conditionsMatch(narrow, txn(), facts())).toBe(false);
    expect(() => checkConditions(narrow)).toThrow("至少要設一個條件：對象、描述、GL code、交易類型、Mercury 對象、卡片或Stripe 商品");
    expect(() => checkConditions({ ...narrow, payee_type: "contains", payee_value: "GIT", amount_min_cents: 6000 })).toThrow("金額下限不能大於上限");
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
  const labels = (offered: boolean) => ROWS.filter(([, c]) => !!c.given === offered).map(([k]) => RULE_CONDITIONS[k].label);

  it("propose_rule names every condition the AI can give, in the system prompt and in its description", () => {
    const t = commandTools(db(), { today: TODAY }).tools.find((x) => x.name === "propose_rule")!;
    // Those it cannot give are taken out first: 對象 is not named by Mercury 對象
    const unnamed = (text: string) => labels(true).filter((l) => !labels(false).reduce((s, x) => s.replaceAll(x, ""), text).includes(l));
    expect({ promptLine: unnamed(t.promptLine), description: unnamed(t.description) }).toEqual({ promptLine: [], description: [] });
  });
});

const emptyChoices = () => Object.fromEntries(Object.keys(RULE_CONDITIONS).map((k) => [k, []])) as unknown as Record<ConditionKey, Choice[]>;
