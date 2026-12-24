import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { reapplyRules } from "../src/classify/engine";
import { payoutsForDeposit } from "../src/classify/stripe-deposit";
import { runSync } from "../src/jobs";
import { NO_CONDITIONS } from "../src/rule-conditions";
import { saveRule } from "../src/rules";
import { memoryMercury, type MercuryTxn } from "../src/sync/mercury-source";
import { ingestStripeEvent } from "../src/sync/stripe";
import { memoryStripes, type StripeBalanceTxnRecord, type StripePayoutRecord, type StripeRecords } from "../src/sync/stripe-source";
import { envWith, oneStripe, STRIPE } from "./env";
import { db, fakeAi, freshDb, lock, one, post, setSetting } from "./helpers";

beforeEach(freshDb);

// Made-up Stripe and Mercury data only (hard rule 10)
const T = (iso: string) => Date.parse(iso) / 1000;
const E = envWith(oneStripe);

/** A Stripe payout of $19.12, made on 2026-03-10 and arriving at the bank on 2026-03-12 */
const PAYOUT: StripeBalanceTxnRecord = {
  id: "txn_test_po1", object: "balance_transaction", amount: -1912, fee: 0, net: -1912, currency: "usd", created: T("2026-03-10T18:00:00Z"),
  available_on: T("2026-03-10T18:00:00Z"), reporting_category: "payout", type: "payout", source: "po_test_1", status: "available", description: "STRIPE PAYOUT",
};

function stripeRecords(txns: StripeBalanceTxnRecord[], payouts: StripePayoutRecord[] = [{ id: "po_test_1", amount: 1912, arrival_date: T("2026-03-12T12:00:00Z") }]): StripeRecords {
  return {
    account: { id: "acct_test_po", created: T("2025-03-01T18:00:00Z") },
    balance: { available: [{ amount: 0, currency: "usd" }], pending: [{ amount: txns.reduce((s, t) => s + t.net, 0), currency: "usd" }] },
    balanceTransactions: txns,
    payouts,
  };
}
const stripe = (txns: StripeBalanceTxnRecord[], payouts?: StripePayoutRecord[]) => memoryStripes({ [STRIPE.key]: stripeRecords(txns, payouts) });

/** A deposit from Stripe into Mercury Checking */
const deposit = (id: string, amount: number, day = "2026-03-12"): MercuryTxn => ({
  id, amount, status: "sent", kind: "externalTransfer", createdAt: `${day}T15:00:00Z`, postedAt: `${day}T16:00:00Z`, counterpartyName: "STRIPE", bankDescription: "STRIPE TRANSFER",
});
function mercury(txns: MercuryTxn[]) {
  const balance = txns.reduce((s, t) => s + t.amount, 0);
  return memoryMercury({
    accounts: [{ id: "A1", name: "Mercury Checking", status: "active", type: "mercury", kind: "checking", createdAt: "2025-06-01T12:00:00Z", currentBalance: balance, availableBalance: balance }],
    txns: txns.map((t) => ({ ...t, accountId: "A1" })),
  });
}

/** The owner's old 規則: everything from Stripe is income */
const incomeRule = () =>
  saveRule(db(), { ...NO_CONDITIONS, payee_type: "contains", payee_value: "stripe", category_code: "4000", priority: 10, auto_confirm: 1 });
const ai = fakeAi({ classifier: async () => ({ model: "m", results: [] }) });
const depositRow = (id: string) =>
  one<{ id: string; category_code: string; classified_by: string | null; review_status: string; linked_txn_id: string | null }>(
    "SELECT id, category_code, classified_by, review_status, linked_txn_id FROM transactions WHERE source = 'mercury' AND external_id = ?", id);
const payoutId = async () => (await one<{ id: string }>("SELECT id FROM transactions WHERE external_id = 'txn_test_po1'"))!.id;

describe("the Mercury side of a Stripe payout", () => {
  it("is filed 8000 ahead of an income 規則 and paired with the payout", async () => {
    await incomeRule();
    await runSync(E, { stripe: stripe([PAYOUT]), mercury: mercury([deposit("dep1", 19.12)]), ai });
    const d = await depositRow("dep1");
    expect(d).toMatchObject({ category_code: "8000", classified_by: "fixed", review_status: "auto" });
    expect(d!.linked_txn_id).toBe(await payoutId());
    expect(await one("SELECT linked_txn_id FROM transactions WHERE external_id = 'txn_test_po1'")).toEqual({ linked_txn_id: d!.id });
  });

  it("a deposit from Stripe that matches no payout waits in 待確認, not filed by the 規則", async () => {
    await incomeRule();
    await runSync(E, { stripe: stripe([PAYOUT]), mercury: mercury([deposit("dep1", 19.12), deposit("odd", 50)]), ai });
    expect(await depositRow("odd")).toMatchObject({ category_code: "9999", classified_by: null, review_status: "needs_review", linked_txn_id: null });
    expect(await depositRow("dep1")).toMatchObject({ category_code: "8000" });
  });

  it("a deposit whose amount matches but which arrives more than 5 days from the payout matches none", async () => {
    await incomeRule();
    await runSync(E, { stripe: stripe([PAYOUT]), mercury: mercury([deposit("late", 19.12, "2026-03-20")]), ai });
    expect(await depositRow("late")).toMatchObject({ category_code: "9999", classified_by: null, review_status: "needs_review" });
  });

  it("a deposit that came before its payout was read is filed 8000 when the payout arrives", async () => {
    await incomeRule();
    await runSync(E, { stripe: stripe([]), mercury: mercury([deposit("dep1", 19.12)]), ai }); // the payout is not read yet
    expect(await depositRow("dep1")).toMatchObject({ category_code: "9999", classified_by: null, review_status: "needs_review" });
    await runSync(E, { stripe: stripe([PAYOUT]), mercury: mercury([deposit("dep1", 19.12)]), ai });
    const d = await depositRow("dep1");
    expect(d).toMatchObject({ category_code: "8000", classified_by: "fixed" });
    expect(d!.linked_txn_id).toBe(await payoutId());
  });

  it("a deposit a 規則 filed before Stripe was connected is not changed behind the owner's back: it waits in 待確認 with 8000 suggested", async () => {
    await saveRule(db(), { ...NO_CONDITIONS, payee_type: "contains", payee_value: "stripe", category_code: "4000", priority: 10, auto_confirm: 0 });
    await runSync(env, { mercury: mercury([deposit("dep1", 19.12)]), ai });
    expect(await depositRow("dep1")).toMatchObject({ category_code: "4000", review_status: "auto" });
    await runSync(E, { stripe: stripe([PAYOUT]), mercury: mercury([deposit("dep1", 19.12)]), ai });
    expect(await depositRow("dep1")).toMatchObject({ category_code: "8000", review_status: "needs_review", classified_by: "fixed" });
  });

  it("without STRIPE_ACCOUNTS, the 規則 files it as today", async () => {
    await incomeRule();
    await runSync(env, { mercury: mercury([deposit("dep1", 19.12), deposit("odd", 50)]), ai });
    expect(await depositRow("dep1")).toMatchObject({ category_code: "4000", classified_by: expect.stringMatching(/^rule:/) });
    expect(await depositRow("odd")).toMatchObject({ category_code: "4000", classified_by: expect.stringMatching(/^rule:/) });
  });
});

describe("Stripe taken out of the settings", () => {
  it("while a payout was on its way: its deposit is not counted as income a second time; one that is no payout's is the 規則's again", async () => {
    await incomeRule();
    await runSync(E, { stripe: stripe([PAYOUT]), mercury: memoryMercury(), ai });
    await runSync(env, { mercury: mercury([deposit("dep1", 19.12), deposit("other", 50)]), ai });
    expect(await depositRow("dep1")).toMatchObject({ category_code: "8000", classified_by: "fixed", linked_txn_id: await payoutId() });
    expect(await depositRow("other")).toMatchObject({ category_code: "4000", classified_by: expect.stringMatching(/^rule:/) });
  });

  it("a deposit paired before, still waiting for the owner, stays 8000 when a 規則 is saved", async () => {
    await setSetting(db(), "large_amount_cents", 1000);
    await runSync(E, { stripe: stripe([PAYOUT]), mercury: mercury([deposit("dep1", 19.12)]), ai });
    await runSync(env, { mercury: mercury([deposit("dep1", 19.12)]), ai });
    const paired = { category_code: "8000", review_status: "needs_review", linked_txn_id: await payoutId() };
    expect(await depositRow("dep1")).toMatchObject(paired);
    await incomeRule();
    await reapplyRules(db());
    expect(await depositRow("dep1")).toMatchObject(paired);
  });
});

describe("one rule for which payout a deposit is the Mercury side of", () => {
  /** Made on 2026-03-06, arriving at the bank on 2026-03-10 */
  const EARLY: StripeBalanceTxnRecord = { ...PAYOUT, created: T("2026-03-06T18:00:00Z"), available_on: T("2026-03-06T18:00:00Z") };
  const EARLY_ARRIVAL: StripePayoutRecord[] = [{ id: "po_test_1", amount: 1912, arrival_date: T("2026-03-10T12:00:00Z") }];

  it("the window is measured from the day the payout reaches the bank, at both edges", async () => {
    await runSync(E, { stripe: stripe([PAYOUT]), mercury: mercury([]), ai });
    const po = await payoutId();
    const on = (day: string) => payoutsForDeposit(db(), { amount_cents: 1912, txn_date: day, source_date: day });
    expect(await on("2026-03-07")).toEqual([po]);
    expect(await on("2026-03-17")).toEqual([po]);
    expect(await on("2026-03-06")).toEqual([]);
    expect(await on("2026-03-18")).toEqual([]);
  });

  it("a deposit filed 8000 against a payout is paired with it, though the payout was made more than 5 days before", async () => {
    await incomeRule();
    await runSync(E, { stripe: stripe([EARLY], EARLY_ARRIVAL), mercury: mercury([deposit("dep1", 19.12, "2026-03-12")]), ai });
    const d = await depositRow("dep1");
    expect(d).toMatchObject({ category_code: "8000", classified_by: "fixed" });
    expect(d!.linked_txn_id).toBe(await payoutId());
    expect(await one("SELECT COUNT(*) AS n FROM alerts WHERE kind = 'transfer_unmatched' AND resolved_at IS NULL")).toEqual({ n: 0 });
  });

  it("a payout adjusted away from 8000 in a closed month is not the other side of a deposit", async () => {
    await runSync(E, { stripe: stripe([PAYOUT]), mercury: mercury([]), ai });
    const po = await payoutId();
    await lock("2026-03");
    expect((await post(`/transactions/${po}/adjust`, { category_code: "4000", reason: "not a payout" })).status).toBe(303);
    // Its effective 分類 is 4000 now: a deposit of its amount, recorded late, has no payout to be the side of
    expect(await payoutsForDeposit(db(), { amount_cents: 1912, txn_date: "2026-12-21", source_date: "2026-03-12" })).toEqual([]);
  });

  it("a payout that arrives by webhook files the deposit that was waiting for it", async () => {
    await incomeRule();
    const records = stripeRecords([]);
    const connect = memoryStripes({ [STRIPE.key]: records });
    await runSync(E, { stripe: connect, mercury: mercury([deposit("dep1", 19.12)]), ai });
    expect(await depositRow("dep1")).toMatchObject({ category_code: "9999", classified_by: null });
    records.balanceTransactions = [PAYOUT];
    records.events = [{ id: "evt_test_po", type: "payout.paid", data: { object: { id: "po_test_1", object: "payout", balance_transaction: "txn_test_po1" } } }];
    const r = await ingestStripeEvent(db(), connect(STRIPE), "stripe_acct_test_po", false, "evt_test_po");
    expect(r.outcome).toBe("ingested");
    expect(await depositRow("dep1")).toMatchObject({ category_code: "8000", classified_by: "fixed" });
    await runSync(E, { stripe: connect, mercury: mercury([deposit("dep1", 19.12)]), ai });
    expect((await depositRow("dep1"))!.linked_txn_id).toBe(await payoutId());
  });
});
