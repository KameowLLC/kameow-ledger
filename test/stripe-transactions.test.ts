import { beforeEach, describe, expect, it } from "vitest";
import { classifyQueueWithAI, reclassifyWithAI, type AiClassifier } from "../src/classify/engine";
import { SYSTEM_ASSIGNED, stripeFixedCategory } from "../src/classify/fixed";
import { PAYMENT_FEES } from "../src/category-roles";
import { runSync } from "../src/jobs";
import { bookBalances } from "../src/ledger/reconcile";
import { saveRule } from "../src/rules";
import { syncStripe } from "../src/sync/stripe";
import { STRIPE_DESCRIPTION } from "../src/sync/stripe-facts";
import { memoryStripes, type StripeBalanceTxnRecord, type StripeRecords } from "../src/sync/stripe-source";
import { memoryMercury } from "../src/sync/mercury-source";
import { envWith, oneStripe, STRIPE } from "./env";
import { count, db, fakeAi, freshDb, html, lock, one } from "./helpers";

beforeEach(freshDb);

// Made-up Stripe data only (hard rule 10): products, amounts, ids, and a customer whose details must never be stored
const CUSTOMER = { email: "payer@example.com", name: "Example Payer", phone: "+1 555 0100", address: { line1: "1 Example Road", city: "Exampleville", postal_code: "00000", country: "US" } };
const SECRET_BITS = ["payer@example.com", "Example Payer", "555 0100", "Example Road", "Exampleville", "4242", "192.0.2.1", "fingerprint_test"];
const T = (iso: string) => Date.parse(iso) / 1000;

const bt = (id: string, over: Partial<StripeBalanceTxnRecord>): StripeBalanceTxnRecord => ({
  id, object: "balance_transaction", amount: 0, fee: 0, net: 0, currency: "usd", created: T("2026-03-10T18:00:00Z"), available_on: T("2026-03-12T00:00:00Z"),
  reporting_category: "charge", type: "charge", source: null, status: "available", description: "Payment from payer@example.com", ...over,
});
/** A $20 sponsorship paid through a Payment Link, Stripe's fee $0.88 */
const PAYMENT = bt("txn_test_pay1", { amount: 2000, fee: 88, net: 1912, source: "ch_test_1" });
const CHARGE = { id: "ch_test_1", object: "charge", payment_intent: "pi_test_1", invoice: null, billing_details: CUSTOMER, receipt_email: CUSTOMER.email, payment_method_details: { card: { last4: "4242", fingerprint: "fingerprint_test" } }, ip: "192.0.2.1" };
const SESSION = {
  id: "cs_test_1", object: "checkout.session", payment_intent: "pi_test_1", payment_link: "plink_test_1", customer_details: CUSTOMER, total_details: { amount_tax: 0 },
  line_items: { data: [{ description: "Example Term sponsorship", price: { product: { id: "prod_test_sponsor", name: "Example Term sponsorship" } } }] },
};

function stripe(txns: StripeBalanceTxnRecord[], extra: Partial<StripeRecords> = {}, pendingCents?: number) {
  const net = txns.reduce((s, t) => s + t.net, 0);
  const records: StripeRecords = {
    account: { id: "acct_test1", created: T("2025-03-01T18:00:00Z") },
    balance: { available: [{ amount: 0, currency: "usd" }], pending: [{ amount: pendingCents ?? net, currency: "usd" }] },
    balanceTransactions: txns,
    charges: [CHARGE],
    checkoutSessions: [SESSION],
    ...extra,
  };
  return { records, connect: memoryStripes({ [STRIPE.key]: records }) };
}
const CONFIG = oneStripe.STRIPE_ACCOUNTS;
const ACCT = "stripe_acct_test1";
const rows = () => db().prepare("SELECT external_id, amount_cents, payee_raw, description, category_code, review_status, classified_by, txn_date, source_date FROM transactions WHERE source = 'stripe' ORDER BY external_id").all().then((r) => r.results);

describe("Stripe balance transactions", () => {
  it("a $20 payment with a $0.88 fee gives +2000 and −88, and the book balance equals Stripe's", async () => {
    const s = stripe([PAYMENT]);
    const stats = await syncStripe(db(), CONFIG, s.connect, { today: "2026-03-20" });
    expect(stats).toMatchObject({ accounts: 1, inserted: 2, more: false });
    expect(await rows()).toEqual([
      { external_id: "txn_test_pay1", amount_cents: 2000, payee_raw: "Stripe", description: "Example Term sponsorship", category_code: "9999", review_status: "needs_review", classified_by: null, txn_date: "2026-03-10", source_date: "2026-03-10" },
      { external_id: "txn_test_pay1:fee", amount_cents: -88, payee_raw: "Stripe", description: "Stripe 手續費", category_code: "6020", review_status: "auto", classified_by: "fixed", txn_date: "2026-03-10", source_date: "2026-03-10" },
    ]);
    expect((await bookBalances(db())).find((b) => b.account_id === ACCT)).toMatchObject({ book_cents: 1912, source_cents: 1912, result: "matched" });
  });

  it("fees, refunds, disputes and payouts file themselves, with no card in 待確認; a payment goes to the AI", async () => {
    const txns = [
      bt("txn_test_po1", { reporting_category: "payout", type: "payout", amount: -1912, net: -1912, source: "po_test_1" }),
      bt("txn_test_dp1", { reporting_category: "dispute", type: "adjustment", amount: -2000, fee: 1500, net: -3500, source: "dp_test_1" }),
      bt("txn_test_re1", { reporting_category: "refund", type: "refund", amount: -500, net: -500, source: "re_test_1" }),
      bt("txn_test_fee1", { reporting_category: "fee", type: "stripe_fee", amount: -200, net: -200, source: null }),
      PAYMENT,
    ];
    const s = stripe(txns, { payouts: [{ id: "po_test_1", amount: 1912, arrival_date: T("2026-03-12T00:00:00Z") }] });
    await syncStripe(db(), CONFIG, s.connect, { today: "2026-03-20" });
    const got = Object.fromEntries((await rows()).map((r) => [r.external_id, [r.amount_cents, r.category_code, r.review_status]]));
    expect(got).toEqual({
      "txn_test_po1": [-1912, "8000", "auto"],
      "txn_test_dp1": [-2000, "4100", "auto"],
      "txn_test_dp1:fee": [-1500, "6020", "auto"],
      "txn_test_re1": [-500, "4100", "auto"],
      "txn_test_fee1": [-200, "6020", "auto"],
      "txn_test_pay1": [2000, "9999", "needs_review"],
      "txn_test_pay1:fee": [-88, "6020", "auto"],
    });
    expect(await count("transactions WHERE source = 'stripe' AND review_status = 'needs_review'")).toBe(1);
    const sum = (await rows()).reduce((n, r) => n + (r.amount_cents as number), 0);
    expect(sum).toBe(txns.reduce((n, t) => n + t.net, 0));
    // The payout carries its arrival day, for the Mercury side
    const raw = JSON.parse((await one<{ raw_json: string }>("SELECT raw_json FROM transactions WHERE external_id = 'txn_test_po1'"))!.raw_json);
    expect(raw).toMatchObject({ payout: "po_test_1", arrival_date: T("2026-03-12T00:00:00Z") });
    // A payment is sent to the AI like any 待分類 交易
    const sent: { id: string; description: string }[] = [];
    await classifyQueueWithAI(db(), async (items) => (sent.push(...items), { model: "fake", results: [] }), 1); // one call: an unanswered 交易 is asked again
    expect(sent.map((i) => [i.description, (i as never as { amount_usd: number }).amount_usd])).toEqual([["Example Term sponsorship", 20]]);
  });

  it("6020 is filed by the system, so it cannot be deactivated", () => {
    expect(PAYMENT_FEES).toBe("6020");
    expect(SYSTEM_ASSIGNED.has("6020")).toBe(true);
  });

  it("a 交易 whose 描述 is the ledger's own words files itself, so no 規則 has to find it by words that follow the language", () => {
    const kinds = Object.keys(STRIPE_DESCRIPTION);
    expect(kinds.filter((k) => !stripeFixedCategory({ part: k === "fee" ? "fee" : "net", reportingCategory: k }))).toEqual([]);
  });

  it("a payment with sales tax waits in 待分類 with a 警示: no 規則 files it and it is never sent to the AI", async () => {
    await saveRule(db(), { payee_type: "contains", payee_value: "stripe", desc_type: null, desc_value: null, counterparty_id: null, gl_code: null, txn_kind: null, card_id: null, stripe_product_id: null, direction: null, amount_min_cents: null, amount_max_cents: null, category_code: "4000", priority: 10, auto_confirm: 1 });
    const taxed = bt("txn_test_tax1", { amount: 2160, fee: 93, net: 2067, source: "ch_test_tax" });
    const s = stripe([taxed, PAYMENT], {
      charges: [CHARGE, { ...CHARGE, id: "ch_test_tax", payment_intent: "pi_test_tax" }],
      checkoutSessions: [SESSION, { ...SESSION, id: "cs_test_tax", payment_intent: "pi_test_tax", total_details: { amount_tax: 160 } }],
    });
    await syncStripe(db(), CONFIG, s.connect, { today: "2026-03-20" });
    const t = (await one<{ id: string; category_code: string; classified_by: string | null; review_status: string }>("SELECT id, category_code, classified_by, review_status FROM transactions WHERE external_id = 'txn_test_tax1'"))!;
    expect(t).toMatchObject({ category_code: "9999", classified_by: null, review_status: "needs_review" });
    // The untaxed payment is filed by the 規則
    expect(await one("SELECT category_code, classified_by FROM transactions WHERE external_id = 'txn_test_pay1'")).toMatchObject({ category_code: "4000" });
    // One 警示, for the payment: its fee is filed by 固定對應 like any other
    expect(await count("alerts WHERE kind = 'stripe_sales_tax'")).toBe(1);
    expect(await one("SELECT category_code, classified_by FROM transactions WHERE external_id = 'txn_test_tax1:fee'")).toEqual({ category_code: "6020", classified_by: "fixed" });
    const alert = await one<{ ref: string; message: string }>("SELECT ref, message FROM alerts WHERE kind = 'stripe_sales_tax' AND resolved_at IS NULL");
    expect(alert!.ref).toBe(t.id);
    expect(alert!.message).toContain("$1.60");
    const sent: { id: string }[] = [];
    const capture: AiClassifier = async (items) => (sent.push(...items), { model: "fake", results: [] });
    await classifyQueueWithAI(db(), capture);
    expect(sent.map((i) => i.id)).not.toContain(t.id);
    await expect(reclassifyWithAI(db(), capture, t.id)).rejects.toThrow(/銷售稅/);
    expect(sent.map((i) => i.id)).not.toContain(t.id);
  });

  it("a payment dated in a closed month is recorded today, with its own date kept in source_date", async () => {
    await lock("2026-03");
    const s = stripe([PAYMENT]);
    await syncStripe(db(), CONFIG, s.connect, { today: "2026-04-02" });
    expect((await rows()).map((r) => [r.external_id, r.txn_date, r.source_date])).toEqual([
      ["txn_test_pay1", "2026-04-02", "2026-03-10"],
      ["txn_test_pay1:fee", "2026-04-02", "2026-03-10"],
    ]);
    expect(await count("alerts WHERE kind = 'late_arrival' AND resolved_at IS NULL")).toBe(2);
  });

  it("running the sync again writes nothing and asks Stripe for no payment again; a run cut short resumes where it stopped", async () => {
    const txns = [5, 4, 3, 2, 1].map((n) => bt(`txn_test_r${n}`, { amount: 1000, fee: 59, net: 941, created: T(`2026-03-0${n}T18:00:00Z`), source: "ch_test_1" }));
    const s = stripe(txns);
    const first = await syncStripe(db(), CONFIG, s.connect, { today: "2026-03-20", budget: 4, pageSize: 2 });
    expect(first).toMatchObject({ more: true, pending_accounts: 1 });
    expect(await one("SELECT sync_position IS NOT NULL AS saved FROM money_accounts WHERE id = ?", ACCT)).toEqual({ saved: 1 });
    let runs = 1;
    while ((await syncStripe(db(), CONFIG, s.connect, { today: "2026-03-20", budget: 4, pageSize: 2 })).more) runs++;
    expect(runs).toBeGreaterThan(1);
    expect(await count("transactions WHERE source = 'stripe'")).toBe(10);
    expect(await one("SELECT sync_position FROM money_accounts WHERE id = ?", ACCT)).toEqual({ sync_position: null });

    const reads = s.records.reads!.length;
    const again = await syncStripe(db(), CONFIG, s.connect, { today: "2026-03-20" });
    expect(again).toMatchObject({ inserted: 0, updated: 0, more: false });
    expect(s.records.reads!.slice(reads).filter((r) => r.startsWith("payment:"))).toEqual([]);
    expect(await count("transactions WHERE source = 'stripe'")).toBe(10);
  });

  it("nothing about the customer is stored: raw_json keeps only what ADR 0011 §9 lists", async () => {
    const s = stripe([PAYMENT]);
    await syncStripe(db(), CONFIG, s.connect, { today: "2026-03-20" });
    const { results } = await db().prepare("SELECT raw_json, description, payee_raw FROM transactions WHERE source = 'stripe'").all<{ raw_json: string; description: string; payee_raw: string }>();
    for (const r of results) {
      expect(Object.keys(JSON.parse(r.raw_json)).sort()).toEqual([
        "amount", "amount_tax", "arrival_date", "available_on", "created", "currency", "fee", "livemode", "net", "part", "payment_link", "payout", "products", "reporting_category", "source", "type",
      ]);
      for (const x of SECRET_BITS) expect(JSON.stringify(r), x).not.toContain(x);
    }
    expect(JSON.parse(results[0].raw_json)).toMatchObject({ products: [{ id: "prod_test_sponsor", name: "Example Term sponsorship" }], payment_link: "plink_test_1", amount_tax: 0, livemode: false });
  });

  it("an invoice's lines name the products when no Checkout Session does", async () => {
    const s = stripe([PAYMENT], {
      charges: [{ ...CHARGE, payment_intent: "pi_test_inv", invoice: "in_test_1" }],
      checkoutSessions: [],
      invoices: [{ id: "in_test_1", customer_email: CUSTOMER.email, customer_name: CUSTOMER.name, tax: null, lines: { data: [{ description: "1 × Example Pro (at $20.00 / month)", price: { product: { id: "prod_test_pro", name: "Example Pro" } } }] } }],
    });
    await syncStripe(db(), CONFIG, s.connect, { today: "2026-03-20" });
    expect(await one("SELECT description FROM transactions WHERE external_id = 'txn_test_pay1'")).toEqual({ description: "Example Pro" });
  });

  it("Stripe runs before Mercury in a round", async () => {
    const s = stripe([PAYMENT]);
    const r = await runSync(envWith(oneStripe), { mercury: memoryMercury(), stripe: s.connect, ai: fakeAi({ classifier: async () => ({ model: "m", results: [] }) }) });
    expect(r.stripe).toMatchObject({ ok: true, stats: { inserted: 2 } });
    const jobs = (await db().prepare("SELECT job FROM sync_runs ORDER BY id").all<{ job: string }>()).results.map((j) => j.job);
    expect(jobs.indexOf("stripe_sync")).toBeLessThan(jobs.indexOf("mercury_sync"));
  });

  it("the 交易明細 page shows the products, the payout and a link to the payment in Stripe's dashboard", async () => {
    const s = stripe([PAYMENT, bt("txn_test_po1", { reporting_category: "payout", type: "payout", amount: -1912, net: -1912, source: "po_test_1" })], { payouts: [{ id: "po_test_1", amount: 1912, arrival_date: T("2026-03-12T00:00:00Z") }] });
    await syncStripe(db(), CONFIG, s.connect, { today: "2026-03-20" });
    const pay = (await one<{ id: string }>("SELECT id FROM transactions WHERE external_id = 'txn_test_pay1'"))!.id;
    const page = await html(`/transactions/${pay}`);
    expect(page).toContain("Stripe 資料");
    expect(page).toContain("Example Term sponsorship");
    expect(page).toContain("https://dashboard.stripe.com/test/payments/ch_test_1");
    const po = (await one<{ id: string }>("SELECT id FROM transactions WHERE external_id = 'txn_test_po1'"))!.id;
    const poPage = await html(`/transactions/${po}`);
    expect(poPage).toContain("po_test_1");
    expect(poPage).toContain("2026-03-11"); // the arrival day, in Wyoming time
    for (const x of SECRET_BITS) expect(page, x).not.toContain(x);
  });
});
