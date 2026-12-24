import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { runSync } from "../src/jobs";
import { confirmTxn, updateTxnByUser } from "../src/ledger/write";
import { NO_CONDITIONS } from "../src/rule-conditions";
import { saveRule } from "../src/rules";
import { memoryMercury, type MercuryTxn } from "../src/sync/mercury-source";
import { ingestStripeEvent, syncStripe } from "../src/sync/stripe";
import { httpStripe, memoryStripes, type StripeBalanceTxnRecord, type StripeConnect, type StripeRecords } from "../src/sync/stripe-source";
import { envWith, oneStripe, STRIPE } from "./env";
import { count, db, fakeAi, freshDb, html, lock, one, post, setSetting } from "./helpers";

beforeEach(freshDb);

// Made-up Stripe and Mercury data only (hard rule 10)
const T = (iso: string) => Date.parse(iso) / 1000;
const CONFIG = oneStripe.STRIPE_ACCOUNTS;
const PAYOUT: StripeBalanceTxnRecord = {
  id: "txn_test_po1", object: "balance_transaction", amount: -1912, fee: 0, net: -1912, currency: "usd", created: T("2026-03-10T18:00:00Z"),
  available_on: T("2026-03-10T18:00:00Z"), reporting_category: "payout", type: "payout", source: "po_test_1", status: "available", description: "STRIPE PAYOUT",
};
const stripe = () => {
  const records: StripeRecords = {
    account: { id: "acct_test_hist", created: T("2025-03-01T18:00:00Z") },
    balance: { available: [{ amount: 0, currency: "usd" }], pending: [{ amount: -1912, currency: "usd" }] },
    balanceTransactions: [PAYOUT],
    payouts: [{ id: "po_test_1", amount: 1912, arrival_date: T("2026-03-12T12:00:00Z") }],
  };
  return memoryStripes({ [STRIPE.key]: records });
};
const deposit = (id: string, amount: number): MercuryTxn => ({
  id, amount, status: "sent", kind: "externalTransfer", createdAt: "2026-03-12T15:00:00Z", postedAt: "2026-03-12T16:00:00Z", counterpartyName: "STRIPE", bankDescription: "STRIPE TRANSFER",
});
const mercury = (txns: MercuryTxn[]) => {
  const balance = txns.reduce((s, t) => s + t.amount, 0);
  return memoryMercury({
    accounts: [{ id: "A1", name: "Mercury Checking", status: "active", type: "mercury", kind: "checking", createdAt: "2025-06-01T12:00:00Z", currentBalance: balance, availableBalance: balance }],
    txns: txns.map((t) => ({ ...t, accountId: "A1" })),
  });
};
const ai = fakeAi({ classifier: async () => ({ model: "m", results: [] }) });
const DEPOSITS = [deposit("dep1", 19.12), deposit("odd", 50)];
const withStripe = () => runSync(envWith(oneStripe), { stripe: stripe(), mercury: mercury(DEPOSITS), ai });
type Row = { id: string; category_code: string; classified_by: string | null; review_status: string; linked_txn_id: string | null };
const row = (id: string) => one<Row>("SELECT id, category_code, classified_by, review_status, linked_txn_id FROM transactions WHERE source = 'mercury' AND external_id = ?", id);
const payoutId = async () => (await one<{ id: string }>("SELECT id FROM transactions WHERE external_id = 'txn_test_po1'"))!.id;

/** Before Stripe is connected: the owner's 「Stripe → 4000」 規則 files and confirms every deposit from Stripe */
async function filedAsIncome() {
  await saveRule(db(), { ...NO_CONDITIONS, payee_type: "contains", payee_value: "stripe", category_code: "4000", priority: 10, auto_confirm: 1 });
  await runSync(env, { mercury: mercury(DEPOSITS), ai });
  expect(await row("dep1")).toMatchObject({ category_code: "4000", review_status: "confirmed" });
}

describe("putting right the Stripe deposits already filed as income", () => {
  it("open month: a confirmed 4000 deposit returns to 待確認 with 8000 suggested, with an audit entry; confirming it pairs it", async () => {
    await filedAsIncome();
    await withStripe();
    const d = (await row("dep1"))!;
    expect(d).toMatchObject({ category_code: "8000", review_status: "needs_review", classified_by: "fixed" });
    const audit = await one<{ actor: string; before_json: string; after_json: string }>(
      "SELECT actor, before_json, after_json FROM audit_log WHERE entity = 'transaction' AND entity_id = ? AND action = 'classify' ORDER BY at DESC LIMIT 1", d.id);
    expect(audit!.actor).toBe("system");
    expect(JSON.parse(audit!.before_json)).toMatchObject({ category_code: "4000", review_status: "confirmed" });
    expect(JSON.parse(audit!.after_json)).toMatchObject({ category_code: "8000", review_status: "needs_review" });
    // A deposit that matches no payout is left as the owner filed it
    expect(await row("odd")).toMatchObject({ category_code: "4000", review_status: "confirmed" });

    await confirmTxn(db(), d.id);
    await runSync(envWith(oneStripe), { stripe: stripe(), mercury: mercury(DEPOSITS), ai });
    expect(await row("dep1")).toMatchObject({ category_code: "8000", review_status: "confirmed", linked_txn_id: await payoutId() });
  });

  it("open month: an AI suggestion of 4000 the owner confirmed is put right too", async () => {
    const answer = fakeAi({ classifier: async (items) => ({ model: "m", results: items.map((i) => ({ id: i.id, category_code: "4000", confidence: 0.9, reason: "Example" })) }) });
    await runSync(env, { mercury: mercury(DEPOSITS), ai: answer });
    const d = (await row("dep1"))!;
    expect(d).toMatchObject({ category_code: "4000", review_status: "needs_review", classified_by: "ai:m" });
    await confirmTxn(db(), d.id);
    expect(await row("dep1")).toMatchObject({ review_status: "confirmed", classified_by: "ai:m" });
    await withStripe();
    expect(await row("dep1")).toMatchObject({ category_code: "8000", review_status: "needs_review", classified_by: "fixed" });
  });

  it("the reason is the system's own, not the AI's, and reads in the language of the page", async () => {
    await filedAsIncome();
    await withStripe();
    const { id } = (await row("dep1"))!;
    const pages = async () => [await html("/review"), await html(`/transactions/${id}`)];
    for (const page of await pages()) {
      expect(page).toContain("這筆是 Stripe 撥款到 Mercury（內部轉帳）");
      expect(page).not.toMatch(/AI：這筆是|AI 的理由/);
    }
    await setSetting(db(), "language", "en");
    for (const page of await pages()) {
      expect(page).toContain("This is a Stripe payout to Mercury (an internal transfer)");
      expect(page).not.toMatch(/AI: This is|The AI&#39;s reason/);
    }
  });

  it("the owner keeps 4000 on the card: the next sync does not bring it back, and it is no longer paired", async () => {
    await filedAsIncome();
    await withStripe();
    const d = (await row("dep1"))!;
    await updateTxnByUser(db(), d.id, { category_code: "4000" });
    await withStripe();
    await withStripe();
    expect(await row("dep1")).toMatchObject({ category_code: "4000", review_status: "confirmed", classified_by: "user", linked_txn_id: null });
    expect(await one("SELECT linked_txn_id FROM transactions WHERE external_id = 'txn_test_po1'")).toEqual({ linked_txn_id: null });
    // Sent back once
    expect(await count("audit_log WHERE entity_id = ? AND action = 'classify' AND json_extract(after_json, '$.category_code') = '8000'", d.id)).toBe(1);
  });

  it("closed month: an 調整 proposal for the owner; nothing changes until it is confirmed", async () => {
    await filedAsIncome();
    await lock("2026-03");
    await withStripe();
    const d = (await row("dep1"))!;
    expect(d).toMatchObject({ category_code: "4000", review_status: "confirmed" });
    expect(await count("transactions WHERE adjusts_txn_id = ?", d.id)).toBe(0);
    const alert = await one<{ ref: string; message: string }>("SELECT ref, message FROM alerts WHERE kind = 'stripe_deposit_adjust' AND resolved_at IS NULL");
    expect(alert!.ref).toBe(d.id);
    expect(alert!.message).toContain("$19.12");
    const page = await html(`/transactions/${d.id}`);
    expect(page).toContain("確認調整為 8000");
    expect(page).toContain('value="這筆是 Stripe 撥款到 Mercury（內部轉帳）');
    await setSetting(db(), "language", "en");
    expect(await html(`/transactions/${d.id}`)).toContain('value="This is a Stripe payout to Mercury (an internal transfer)');
    await setSetting(db(), "language", "zh-Hant");

    // Running again proposes nothing more
    await withStripe();
    expect(await count("alerts WHERE kind = 'stripe_deposit_adjust'")).toBe(1);

    // The owner confirms it: an 調整, through the same route and checks as the page's own 調整 form
    const res = await post(`/transactions/${d.id}/adjust`, { category_code: "8000", reason: "Stripe 撥款，收入已在 Stripe 帳戶記過" });
    expect(res.status).toBe(303);
    expect(await count("transactions WHERE adjusts_txn_id = ? AND status = 'posted'", d.id)).toBe(2);
    await withStripe();
    expect(await count("alerts WHERE kind = 'stripe_deposit_adjust' AND resolved_at IS NULL")).toBe(0);
    expect(await html(`/transactions/${d.id}`)).not.toContain("確認調整為 8000");
  });

  it("closed month: a deposit adjusted to 8000 is paired with its payout, and unpaired again when adjusted away", async () => {
    await filedAsIncome();
    await lock("2026-03");
    await withStripe();
    const d = (await row("dep1"))!;
    const po = await payoutId();
    expect((await post(`/transactions/${d.id}/adjust`, { category_code: "8000", reason: "Stripe 撥款" })).status).toBe(303);
    await withStripe();
    // The closed month itself does not change: only linked_txn_id is set
    expect(await row("dep1")).toMatchObject({ category_code: "4000", review_status: "confirmed", linked_txn_id: po });
    expect(await one("SELECT linked_txn_id FROM transactions WHERE id = ?", po)).toEqual({ linked_txn_id: d.id });
    expect(await count("alerts WHERE kind = 'transfer_unmatched' AND resolved_at IS NULL")).toBe(0);

    // Adjusted away from 8000 again: the pair is broken, and the payout is unmatched once more
    expect((await post(`/transactions/${d.id}/adjust`, { category_code: "4000", reason: "其實是收入" })).status).toBe(303);
    await withStripe();
    expect(await row("dep1")).toMatchObject({ linked_txn_id: null });
    expect(await one("SELECT linked_txn_id FROM transactions WHERE id = ?", po)).toEqual({ linked_txn_id: null });
  });

  it("closed month: marking the 警示 已處理 declines the proposal for good", async () => {
    await filedAsIncome();
    await lock("2026-03");
    await withStripe();
    const d = (await row("dep1"))!;
    await db().prepare("UPDATE alerts SET resolved_at = '2026-12-01T00:00:00Z' WHERE kind = 'stripe_deposit_adjust'").run();
    await withStripe();
    expect(await count("alerts WHERE kind = 'stripe_deposit_adjust' AND resolved_at IS NULL")).toBe(0);
    expect(await html(`/transactions/${d.id}`)).not.toContain("確認調整為 8000");
  });
});

describe("when deposits are put right: once every Stripe account's history is imported, by the sync or the webhook", () => {
  const records = (txns: StripeBalanceTxnRecord[]): StripeRecords => ({
    account: { id: "acct_test_hist", created: T("2025-03-01T18:00:00Z") },
    balance: { available: [{ amount: 0, currency: "usd" }], pending: [{ amount: txns.reduce((s, t) => s + t.net, 0), currency: "usd" }] },
    balanceTransactions: txns,
    payouts: [{ id: "po_test_1", amount: 1912, arrival_date: T("2026-03-12T12:00:00Z") }],
  });
  const reopened = { category_code: "8000", review_status: "needs_review", classified_by: "fixed" };

  it("not while an import is cut short; once it is finished", async () => {
    await filedAsIncome();
    await syncStripe(db(), CONFIG, stripe(), { budget: 0 });
    expect(await row("dep1")).toMatchObject({ category_code: "4000", review_status: "confirmed" });
    await syncStripe(db(), CONFIG, stripe());
    expect(await row("dep1")).toMatchObject(reopened);
  });

  it("not while an account whose import is not finished fails; once every account is read", async () => {
    await filedAsIncome();
    const TWO = JSON.stringify([STRIPE, { name: "Example Shop", key: "rk_test_shop" }]);
    const shop: StripeRecords = { account: { id: "acct_test_shop", created: T("2025-05-10T18:00:00Z") }, balance: { available: [], pending: [] } };
    const good = memoryStripes({ [STRIPE.key]: records([PAYOUT]), rk_test_shop: shop });
    const broken: StripeConnect = (a) => (a.key === "rk_test_shop" ? httpStripe(a.key, (async () => new Response("{}", { status: 401 })) as typeof fetch) : good(a));
    await syncStripe(db(), TWO, good, { budget: 0 }); // both imports start, cut short
    await expect(syncStripe(db(), TWO, broken)).rejects.toThrow("Example Shop");
    expect(await row("dep1")).toMatchObject({ category_code: "4000", review_status: "confirmed" });
    await syncStripe(db(), TWO, good);
    expect(await row("dep1")).toMatchObject(reopened);
  });

  it("a payout that arrives by webhook puts right the deposit filed as income", async () => {
    await filedAsIncome();
    const r = records([]);
    const connect = memoryStripes({ [STRIPE.key]: r });
    await syncStripe(db(), CONFIG, connect); // imported, with no payout yet
    expect(await row("dep1")).toMatchObject({ category_code: "4000", review_status: "confirmed" });
    r.balanceTransactions = [PAYOUT];
    r.events = [{ id: "evt_test_po", type: "payout.paid", data: { object: { id: "po_test_1", object: "payout", balance_transaction: "txn_test_po1" } } }];
    await ingestStripeEvent(db(), connect(STRIPE), "stripe_acct_test_hist", false, "evt_test_po");
    expect(await row("dep1")).toMatchObject(reopened);
  });
});
