import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { said, say, type Message } from "../src/i18n";
import { runSync } from "../src/jobs";
import { checkClose } from "../src/ledger/periods";
import { bookBalances } from "../src/ledger/reconcile";
import { syncStripe } from "../src/sync/stripe";
import { httpStripe, memoryStripes, stripeAccounts, type StripeConnect, type StripeRecords } from "../src/sync/stripe-source";
import { envWith } from "./env";
import { bankReports, count, db, fakeAi, freshDb, html, one, urlOf } from "./helpers";
import { memoryMercury } from "../src/sync/mercury-source";

beforeEach(freshDb);

// Made-up Stripe accounts and test-mode keys (hard rule 10)
const SPONSOR: StripeRecords = {
  account: { id: "acct_test1", created: Date.parse("2025-03-01T03:00:00Z") / 1000 }, // 2025-02-28 in Wyoming
  balance: { available: [{ amount: 1500, currency: "usd" }], pending: [{ amount: 412, currency: "usd" }] },
};
const SHOP: StripeRecords = {
  account: { id: "acct_test2", created: Date.parse("2025-05-10T18:00:00Z") / 1000 },
  balance: { available: [{ amount: 0, currency: "usd" }], pending: [] },
};
const TWO = JSON.stringify([
  { name: "Example Sponsor", key: "rk_test_sponsor" },
  { name: "Example Shop", key: "rk_test_shop", webhookSecret: "whsec_test_shop" },
]);
const stripes = memoryStripes({ rk_test_sponsor: SPONSOR, rk_test_shop: SHOP });
const noAi = fakeAi({ classifier: async () => ({ model: "m", results: [] }) });
/** A Stripe that must not be read */
const untouched: StripeConnect = () => {
  throw new Error("Stripe read without STRIPE_ACCOUNTS");
};

describe("Stripe accounts", () => {
  it("without STRIPE_ACCOUNTS nothing changes: no Stripe run, account or 警示", async () => {
    await db().prepare("DELETE FROM money_accounts WHERE source = 'mercury'").run();
    const before = await count("money_accounts");
    const r = await runSync(env, { mercury: memoryMercury(), stripe: untouched, ai: noAi });
    expect(r.stripe).toBeNull();
    expect(await count("money_accounts")).toBe(before);
    expect(await count("sync_runs WHERE job = 'stripe_sync'")).toBe(0);
    expect(await count("alerts")).toBe(0);
  });

  it("each configured account appears as a bank account of the ledger, with the balance Stripe reports", async () => {
    const r = await runSync(envWith({ STRIPE_ACCOUNTS: TWO }), { mercury: memoryMercury(), stripe: stripes, ai: noAi });
    expect(r.stripe).toMatchObject({ ok: true, stats: { accounts: 2 } });
    const { results } = await db()
      .prepare("SELECT id, name, kind, subtype, source, external_id, opening_balance_cents, opening_date, source_balance_cents, active FROM money_accounts WHERE source = 'stripe' ORDER BY id")
      .all();
    expect(results).toEqual([
      { id: "stripe_acct_test1", name: "Example Sponsor", kind: "bank", subtype: "stripe", source: "stripe", external_id: "acct_test1", opening_balance_cents: 0, opening_date: "2025-02-28", source_balance_cents: 1912, active: 1 },
      { id: "stripe_acct_test2", name: "Example Shop", kind: "bank", subtype: "stripe", source: "stripe", external_id: "acct_test2", opening_balance_cents: 0, opening_date: "2025-05-10", source_balance_cents: 0, active: 1 },
    ]);
    expect(await one("SELECT last_synced_at IS NOT NULL AS synced, source_balance_at IS NOT NULL AS at FROM money_accounts WHERE id = 'stripe_acct_test1'")).toEqual({ synced: 1, at: 1 });
    // The keys are nowhere in the database
    expect(await count("sync_runs WHERE stats_json LIKE '%rk_test%' OR error LIKE '%rk_test%'")).toBe(0);

    // A second run updates the same rows: a new balance and a new name, no new account
    const later = memoryStripes({ rk_test_sponsor: { ...SPONSOR, balance: { available: [{ amount: 2000, currency: "usd" }], pending: [] } }, rk_test_shop: SHOP });
    await syncStripe(db(), JSON.stringify([{ name: "Example Sponsorship", key: "rk_test_sponsor" }, { name: "Example Shop", key: "rk_test_shop" }]), later);
    expect(await count("money_accounts WHERE source = 'stripe'")).toBe(2);
    expect(await one("SELECT name, source_balance_cents FROM money_accounts WHERE id = 'stripe_acct_test1'")).toEqual({ name: "Example Sponsorship", source_balance_cents: 2000 });
  });

  it("a Stripe balance the book does not have blocks 關帳, as a Mercury account's does", async () => {
    for (const id of ["chk", "sav"]) await bankReports(id, 0);
    await syncStripe(db(), TWO, stripes);
    const balances = await bookBalances(db());
    expect(balances.find((b) => b.account_id === "stripe_acct_test1")).toMatchObject({ book_cents: 0, source_cents: 1912, result: "mismatched" });
    expect(balances.find((b) => b.account_id === "stripe_acct_test2")).toMatchObject({ book_cents: 0, source_cents: 0, result: "matched" });
    const check = await checkClose(db(), "2026-03", "2026-04-02");
    expect(check.ok).toBe(false);
    expect(check.accounts.join("\n")).toContain("Example Sponsor");
    expect(check.accounts.join("\n")).not.toContain("Example Shop");
  });

  it("a malformed STRIPE_ACCOUNTS raises a 警示 that names the problem and never a key; nothing is read", async () => {
    const cases: [string, RegExp][] = [
      ["not json", /不是 JSON/],
      [JSON.stringify({ name: "Example", key: "rk_test_x" }), /清單/],
      [JSON.stringify([{ key: "rk_test_secret1" }]), /第 1 個.*name/],
      [JSON.stringify([{ name: "Example", key: "" }]), /第 1 個.*key/],
      [JSON.stringify([{ name: "Example", key: "sk_test_secret2" }]), /第 1 個.*rk_/],
      [JSON.stringify([{ name: "A", key: "rk_test_a" }, { name: "B", key: "rk_test_secret3", webhookSecret: 5 }]), /第 2 個.*webhookSecret/],
    ];
    for (const [raw, problem] of cases) {
      expect(stripeAccounts(raw).accounts).toEqual([]);
      await syncStripe(db(), raw, untouched);
      const a = await one<{ message: string; severity: string }>("SELECT message, severity FROM alerts WHERE kind = 'stripe_config' AND resolved_at IS NULL");
      expect(said(a!.message)).toMatch(problem);
      expect(a!.message).not.toMatch(/rk_test|sk_test|secret/);
      expect(a!.severity).toBe("error");
    }
    expect(await count("money_accounts WHERE source = 'stripe'")).toBe(0);
    // Put right, the 警示 ends; removed altogether, it ends too
    await syncStripe(db(), TWO, stripes);
    expect(await count("alerts WHERE kind = 'stripe_config' AND resolved_at IS NULL")).toBe(0);
    await syncStripe(db(), "[", untouched);
    await runSync(env, { mercury: memoryMercury(), stripe: untouched, ai: noAi });
    expect(await count("alerts WHERE kind = 'stripe_config' AND resolved_at IS NULL")).toBe(0);
  });

  it("a balance in another currency raises a 警示; the USD part is the balance compared", async () => {
    const euro = memoryStripes({ rk_test_sponsor: { ...SPONSOR, balance: { available: [{ amount: 1000, currency: "usd" }, { amount: 500, currency: "eur" }], pending: [{ amount: 7, currency: "gbp" }] } } });
    const one1 = JSON.stringify([{ name: "Example Sponsor", key: "rk_test_sponsor" }]);
    await syncStripe(db(), one1, euro);
    expect(await one("SELECT source_balance_cents FROM money_accounts WHERE id = 'stripe_acct_test1'")).toEqual({ source_balance_cents: 1000 });
    const a = await one<{ message: string; ref: string }>("SELECT message, ref FROM alerts WHERE kind = 'stripe_currency' AND resolved_at IS NULL");
    expect(a).toMatchObject({ ref: "stripe_acct_test1" });
    expect(a!.message).toContain("Example Sponsor");
    expect(a!.message).toContain("EUR");
    expect(a!.message).toContain("GBP");
    // The 警示 links to 對帳, which lists it
    expect(await html("/reconciliation")).toContain("有美元以外的餘額（EUR、GBP）");
    await syncStripe(db(), one1, stripes);
    expect(await count("alerts WHERE kind = 'stripe_currency' AND resolved_at IS NULL")).toBe(0);
  });

  it("an account Stripe will not read fails the run with its name, not its key; the other accounts still sync", async () => {
    const broken: StripeConnect = (a) => (a.key === "rk_test_sponsor" ? httpStripe(a.key, (async () => new Response("{}", { status: 401 })) as typeof fetch) : stripes(a));
    const r = await runSync(envWith({ STRIPE_ACCOUNTS: TWO }), { mercury: memoryMercury(), stripe: broken, ai: noAi });
    expect(r.stripe!.ok).toBe(false);
    const error = say(r.stripe!.error as Message);
    expect(error).toContain("Example Sponsor");
    expect(error).toContain("401");
    expect(error).not.toContain("rk_test");
    expect(await count("money_accounts WHERE id = 'stripe_acct_test2'")).toBe(1);
    expect(r.sync.ok).toBe(true); // Mercury still ran
  });
});

describe("帳戶 page", () => {
  it("a Stripe account has its card, with the source and the balance Stripe reports next to the book balance", async () => {
    await syncStripe(db(), TWO, stripes);
    const page = await html("/accounts");
    expect(page).toContain("Example Sponsor");
    expect(page).toContain("Stripe 回報餘額");
    expect(page).toContain("$19.12");
    expect(page).toContain("/transactions?account=stripe_acct_test1");
  });
});

describe("Stripe's API (httpStripe)", () => {
  it("reads the account and the balance with the key as a Bearer token", async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input);
      calls.push({ url, auth: new Headers(init?.headers).get("Authorization") });
      return Response.json(url.endsWith("/v1/account") ? { id: "acct_test1", object: "account", created: 1740798000, email: "owner@example.com" } : { object: "balance", available: [{ amount: 5, currency: "usd" }], pending: [{ amount: -2, currency: "usd" }] });
    }) as typeof fetch;
    const s = httpStripe("rk_test_example", f);
    expect(await s.account()).toEqual({ id: "acct_test1", createdAt: "2025-03-01T03:00:00.000Z" });
    expect(await s.balance()).toEqual({ cents: 3, otherCurrencies: [] });
    expect(calls).toEqual([
      { url: "https://api.stripe.com/v1/account", auth: "Bearer rk_test_example" },
      { url: "https://api.stripe.com/v1/balance", auth: "Bearer rk_test_example" },
    ]);
  });
});
