import { beforeEach, describe, expect, it } from "vitest";
import { commandTools } from "../src/command/tools";
import { NO_CONDITIONS, ruleChoices } from "../src/rule-conditions";
import { listRules, saveRule, type RuleInput } from "../src/rules";
import { syncStripe } from "../src/sync/stripe";
import { memoryStripes, type StripeBalanceTxnRecord, type StripeRecords } from "../src/sync/stripe-source";
import { db, freshDb, html, one } from "./helpers";

beforeEach(freshDb);

// Made-up Stripe data only (hard rule 10)
const T = (iso: string) => Date.parse(iso) / 1000;
const CONFIG = JSON.stringify([{ name: "Example Stripe", key: "rk_test_shop" }]);

type Line = { id: string; name: string };
/** A payment of these products through a Payment Link: its balance transaction, charge and Checkout Session. */
function payment(n: number, lines: Line[], day = "2026-03-10") {
  const bt: StripeBalanceTxnRecord = {
    id: `txn_test_${n}`, object: "balance_transaction", amount: 2000, fee: 88, net: 1912, currency: "usd", created: T(`${day}T18:00:00Z`),
    available_on: T(`${day}T18:00:00Z`) + 2 * 86400, reporting_category: "charge", type: "charge", source: `ch_test_${n}`, status: "available", description: null,
  };
  const charge = { id: `ch_test_${n}`, object: "charge", payment_intent: `pi_test_${n}`, invoice: null };
  const session = {
    id: `cs_test_${n}`, object: "checkout.session", payment_intent: `pi_test_${n}`, payment_link: "plink_test_1", total_details: { amount_tax: 0 },
    line_items: { data: lines.map((p) => ({ description: p.name, price: { product: { id: p.id, name: p.name } } })) },
  };
  return { bt, charge, session };
}
function stripe(payments: ReturnType<typeof payment>[]) {
  const net = payments.reduce((s, p) => s + p.bt.net, 0);
  const records: StripeRecords = {
    account: { id: "acct_test_shop", created: T("2025-03-01T18:00:00Z") },
    balance: { available: [{ amount: 0, currency: "usd" }], pending: [{ amount: net, currency: "usd" }] },
    // Newest first, as Stripe lists them
    balanceTransactions: payments.map((p) => p.bt).reverse(),
    charges: payments.map((p) => p.charge),
    checkoutSessions: payments.map((p) => p.session),
  };
  return memoryStripes({ rk_test_shop: records });
}
const sync = (payments: ReturnType<typeof payment>[]) => syncStripe(db(), CONFIG, stripe(payments), { today: "2026-03-20" });
const filed = (n: number) => one<{ category_code: string; review_status: string; classified_by: string | null }>(
  "SELECT category_code, review_status, classified_by FROM transactions WHERE external_id = ?", `txn_test_${n}`,
);

const TEE: Line = { id: "prod_test_tee", name: "Example Tee" };
const MUG: Line = { id: "prod_test_mug", name: "Example Mug" };
const rule = (product: string, code: string, over: Partial<RuleInput> = {}): RuleInput =>
  ({ ...NO_CONDITIONS, stripe_product_id: product, priority: 100, category_code: code, auto_confirm: 1, ...over });

describe("規則 condition 「Stripe 商品」", () => {
  it("a payment of the product is filed by the 規則, and a payment of another product is not", async () => {
    await saveRule(db(), rule(TEE.id, "4000"));
    await sync([payment(1, [TEE]), payment(2, [MUG])]);
    expect(await filed(1)).toMatchObject({ category_code: "4000", review_status: "confirmed" });
    expect((await filed(1))!.classified_by).toMatch(/^rule:/);
    expect(await filed(2)).toMatchObject({ category_code: "9999", review_status: "needs_review", classified_by: null });
  });

  it("a 規則 saved after the payment arrived files it too", async () => {
    await sync([payment(1, [TEE])]);
    await saveRule(db(), rule(TEE.id, "4000"));
    expect(await filed(1)).toMatchObject({ category_code: "4000", review_status: "confirmed" });
  });

  it("a renamed product keeps its 規則, and the form's list shows its latest name", async () => {
    await saveRule(db(), rule(TEE.id, "4000"));
    await sync([payment(1, [TEE], "2026-03-10"), payment(2, [{ id: TEE.id, name: "Example Tee v2" }], "2026-03-12")]);
    expect(await filed(2)).toMatchObject({ category_code: "4000", review_status: "confirmed" });
    expect((await ruleChoices(db())).stripe_product).toEqual([{ value: TEE.id, name: "Example Tee v2", n: 2 }]);
    const page = await html("/rules");
    expect(page).toContain("Stripe 商品是「Example Tee v2」");
    expect(page).toContain(`<option value="${TEE.id}">Example Tee v2（2 筆）</option>`);
  });

  it("a payment whose products lead to different 會計科目 waits in 待確認, even with a broader 規則 behind them", async () => {
    await saveRule(db(), rule(TEE.id, "4000"));
    await saveRule(db(), rule(MUG.id, "4950"));
    await saveRule(db(), { ...NO_CONDITIONS, payee_type: "equals", payee_value: "STRIPE", priority: 500, category_code: "4000", auto_confirm: 1 });
    await sync([payment(1, [TEE, MUG]), payment(2, [MUG, MUG])]);
    expect(await filed(1)).toMatchObject({ category_code: "9999", review_status: "needs_review", classified_by: null });
    // The same product twice is a payment of that product
    expect(await filed(2)).toMatchObject({ category_code: "4950" });
  });

  it("a payment of two products that no 規則 tells apart is left to the other 規則", async () => {
    await saveRule(db(), rule(TEE.id, "4000"));
    await saveRule(db(), { ...NO_CONDITIONS, payee_type: "equals", payee_value: "STRIPE", priority: 500, category_code: "4950", auto_confirm: 1 });
    await sync([payment(1, [TEE, MUG])]);
    expect(await filed(1)).toMatchObject({ category_code: "4950" });
  });

  it("the AI 指令 sees the products by name in list_rules and may propose a 規則 by one", async () => {
    await sync([payment(1, [TEE])]);
    const { tools } = commandTools(db(), { today: "2026-03-20" });
    const call = async (name: string, input: unknown) => {
      const t = tools.find((x) => x.name === name)!;
      return JSON.parse(await t.run(t.input.parse(input)));
    };
    expect((await call("list_rules", {})).stripe_products).toEqual([{ name: "Example Tee", txns: 1 }]);
    const p = await call("propose_rule", { stripe_product: "example tee", category_code: "4000", auto_confirm: true });
    expect(p.rule).toBe("Stripe 商品是「Example Tee」 → 4000 營業收入");
    expect(await call("propose_rule", { stripe_product: "Example Hat", category_code: "4000", auto_confirm: true })).toEqual({ error: "帳上沒有叫「Example Hat」的 Stripe 商品（list_rules 的 stripe_products）" });
    expect(await listRules(db())).toEqual([]);
  });

  it("a name two products share is refused; a 規則's product is changed and taken off by name", async () => {
    await sync([payment(1, [TEE]), payment(2, [MUG]), payment(3, [{ id: "prod_test_tee2", name: "Example Tee" }])]);
    const id = await saveRule(db(), rule(MUG.id, "4000"));
    const { tools } = commandTools(db(), { today: "2026-03-20" });
    const call = async (name: string, input: unknown) => {
      const t = tools.find((x) => x.name === name)!;
      return JSON.parse(await t.run(t.input.parse(input)));
    };
    expect(await call("propose_rule", { stripe_product: "Example Tee", category_code: "4000", auto_confirm: true }))
      .toEqual({ error: "有 2 個 Stripe 商品叫「Example Tee」，不提這個條件，請負責人在卡片上選" });
    expect(await call("propose_rule_edit", { id, stripe_product: "Example Tee" })).toEqual({ error: "有 2 個 Stripe 商品叫「Example Tee」，不提這個條件，請負責人在卡片上選" });
    const unset = await call("propose_rule_edit", { id, stripe_product: "", payee_value: "stripe" });
    expect(unset.will).toBe("條件改成「對象包含「STRIPE」」");
    await saveRule(db(), rule(MUG.id, "4000", { stripe_product_id: "prod_test_other" }), id);
    const set = await call("propose_rule_edit", { id, stripe_product: "example mug" });
    expect(set.will).toBe("條件改成「Stripe 商品是「Example Mug」」");
  });
});
