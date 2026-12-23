import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_UNPROCESSED_PER_DAY, signWebhook } from "../src/webhook-delivery";
import { memoryStripes, type StripeBalanceTxnRecord, type StripeConnect, type StripeEventRecord, type StripeRecords } from "../src/sync/stripe-source";
import { count, db, freshDb, html, one, withStripe } from "./helpers";

// Made-up Stripe data only (hard rule 10)
const SECRET = "whsec_test_sponsor";
const SHOP_SECRET = "whsec_test_shop";
const ACCOUNTS = JSON.stringify([
  { name: "Example Sponsor", key: "rk_test_sponsor", webhookSecret: SECRET },
  { name: "Example Shop", key: "rk_test_shop", webhookSecret: SHOP_SECRET },
]);
const E = { ...env, STRIPE_ACCOUNTS: ACCOUNTS };
const URL_ = (acct = "acct_test1") => `https://ledger.example.com/webhooks/stripe/${acct}`;
const T = (iso: string) => Date.parse(iso) / 1000;

const PAYMENT: StripeBalanceTxnRecord = {
  id: "txn_test_pay1", object: "balance_transaction", amount: 2000, fee: 88, net: 1912, currency: "usd", created: T("2026-03-10T18:00:00Z"),
  available_on: T("2026-03-12T00:00:00Z"), reporting_category: "charge", type: "charge", source: "ch_test_1", status: "pending",
};
const CHARGE = { id: "ch_test_1", payment_intent: "pi_test_1", invoice: null };
const SESSION = {
  id: "cs_test_1", payment_intent: "pi_test_1", payment_link: "plink_test_1", total_details: { amount_tax: 0 },
  line_items: { data: [{ description: "Example Term sponsorship", price: { product: { id: "prod_test_sponsor", name: "Example Term sponsorship" } } }] },
};
/** The event as Stripe's API returns it: what the ledger trusts */
const EVENT: StripeEventRecord = { id: "evt_test_1", type: "charge.succeeded", data: { object: { id: "ch_test_1", object: "charge", balance_transaction: "txn_test_pay1" } } };

function records(): { sponsor: StripeRecords; shop: StripeRecords; connect: StripeConnect } {
  const sponsor: StripeRecords = {
    account: { id: "acct_test1", created: T("2025-03-01T18:00:00Z") },
    balance: { available: [], pending: [{ amount: 1912, currency: "usd" }] },
    balanceTransactions: [PAYMENT], charges: [CHARGE], checkoutSessions: [SESSION], events: [EVENT],
  };
  const shop: StripeRecords = { account: { id: "acct_test2", created: T("2025-05-10T18:00:00Z") }, balance: { available: [], pending: [] } };
  return { sponsor, shop, connect: memoryStripes({ rk_test_sponsor: sponsor, rk_test_shop: shop }) };
}

/** The body as it arrives: it claims other amounts and another balance transaction, which must never be written */
const body = (id = "evt_test_1", type = "charge.succeeded") =>
  JSON.stringify({ id, object: "event", type, livemode: false, data: { object: { id: "ch_test_1", object: "charge", amount: 999999, balance_transaction: "txn_test_forged", billing_details: { email: "payer@example.com" } } } });

async function deliver(connect: StripeConnect, payload: string, opts: { secret?: string; signature?: string | null; at?: number; acct?: string; env?: object } = {}) {
  const signature = opts.signature !== undefined ? opts.signature : await signWebhook(opts.secret ?? SECRET, payload, opts.at ?? Math.floor(Date.now() / 1000));
  const res = await withStripe(connect).request(URL_(opts.acct), { method: "POST", body: payload, headers: signature ? { "Stripe-Signature": signature } : {} }, opts.env ?? E);
  return { status: res.status, message: await res.text() };
}

const stripeRows = () => db().prepare("SELECT external_id, amount_cents, description FROM transactions WHERE source = 'stripe' ORDER BY external_id").all().then((r) => r.results);

beforeEach(async () => {
  await freshDb();
  // The accounts the daily sync created
  await db().batch([
    db().prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date) VALUES ('stripe_acct_test1', 'Example Sponsor', 'bank', 'stripe', 'stripe', 'acct_test1', '2025-03-01')"),
    db().prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date) VALUES ('stripe_acct_test2', 'Example Shop', 'bank', 'stripe', 'stripe', 'acct_test2', '2025-05-10')"),
  ]);
});

describe("POST /webhooks/stripe/:account", () => {
  it("a valid event writes what Stripe's API returns for it, not what the body says", async () => {
    const s = records();
    expect(await deliver(s.connect, body())).toEqual({ status: 200, message: "ingested" });
    expect(await stripeRows()).toEqual([
      { external_id: "txn_test_pay1", amount_cents: 2000, description: "Example Term sponsorship" },
      { external_id: "txn_test_pay1:fee", amount_cents: -88, description: "Stripe 手續費" },
    ]);
    expect(s.sponsor.reads).toEqual(["event:evt_test_1", "balance_transaction:txn_test_pay1", "payment:ch_test_1"]);
    expect(await one("SELECT id, source, event_type, resource_id, outcome FROM webhook_events")).toEqual({
      id: "evt_test_1", source: "stripe", event_type: "charge.succeeded", resource_id: "txn_test_pay1", outcome: "ingested",
    });
    // Nothing from the body reached the ledger
    expect(await count("transactions WHERE external_id = 'txn_test_forged' OR amount_cents = 999999 OR raw_json LIKE '%payer@example.com%'")).toBe(0);
  });

  it("紀錄 lists a Stripe event as Stripe's, linking to the 交易 it wrote, never as a Mercury 交易", async () => {
    const s = records();
    await deliver(s.connect, body());
    await deliver(s.connect, body("evt_test_x"), { secret: "whsec_wrong" });
    const { id } = (await one<{ id: string }>("SELECT id FROM transactions WHERE external_id = 'txn_test_pay1'"))!;
    const page = await html("/activity?tab=webhook");
    expect(page).toContain("Stripe charge.succeeded");
    expect(page).toContain(`href="/transactions/${id}"`);
    expect(page).toContain("Stripe 被拒絕");
    expect(page).not.toContain("Mercury 交易");
  });

  it("a replayed event is refused: Stripe is not asked again and nothing more is written", async () => {
    const s = records();
    await deliver(s.connect, body());
    expect(await deliver(s.connect, body())).toMatchObject({ status: 200, message: expect.stringContaining("重複") });
    expect(s.sponsor.reads!.filter((r) => r.startsWith("event:"))).toEqual(["event:evt_test_1"]);
    expect(await count("transactions")).toBe(2);
    expect(await count("webhook_events WHERE id = 'evt_test_1'")).toBe(1);
  });

  it("a bad signature, an old timestamp, a missing header: 401, Stripe not asked, nothing written", async () => {
    const s = records();
    expect(await deliver(s.connect, body(), { secret: "whsec_wrong" })).toMatchObject({ status: 401 });
    expect(await deliver(s.connect, body(), { at: Math.floor(Date.now() / 1000) - 301 })).toMatchObject({ status: 401 });
    expect(await deliver(s.connect, body(), { signature: null })).toMatchObject({ status: 401 });
    expect(s.sponsor.reads ?? []).toEqual([]);
    expect(await count("transactions")).toBe(0);
    expect(await count("webhook_events WHERE event_type = 'rejected' AND source = 'stripe'")).toBe(3);
  });

  it("an unknown account is refused, and so is one account's secret on another account's path", async () => {
    const s = records();
    expect(await deliver(s.connect, body(), { acct: "acct_test9" })).toMatchObject({ status: 404 });
    expect(await deliver(s.connect, body(), { acct: "not an id" })).toMatchObject({ status: 404 });
    // Unsigned, an unknown account looks like a known one: nobody learns which accounts exist
    expect(await deliver(s.connect, body(), { acct: "acct_test9", signature: null })).toMatchObject({ status: 401 });
    expect(await deliver(s.connect, body(), { secret: SHOP_SECRET })).toMatchObject({ status: 401 });
    expect(s.sponsor.reads ?? []).toEqual([]);
    expect(await count("transactions")).toBe(0);
    expect(await count("webhook_events WHERE event_type NOT IN ('rejected')")).toBe(0);
  });

  it("no webhook secret (or no STRIPE_ACCOUNTS, or one that does not read): 200 and nothing happens", async () => {
    const s = records();
    const noSecret = JSON.stringify([{ name: "Example Sponsor", key: "rk_test_sponsor" }]);
    for (const STRIPE_ACCOUNTS of [noSecret, undefined, "not json"]) {
      expect(await deliver(s.connect, body(), { env: { ...env, STRIPE_ACCOUNTS } })).toMatchObject({ status: 200 });
    }
    expect(s.sponsor.reads ?? []).toEqual([]);
    expect(await count("transactions")).toBe(0);
    expect(await count("webhook_events WHERE event_type = 'no_secret' AND source = 'stripe'")).toBe(3);
  });

  it("an event Stripe does not have, or one with no balance transaction: 200, nothing written", async () => {
    const s = records();
    s.sponsor.events!.push({ id: "evt_test_2", type: "customer.created", data: { object: { id: "cus_test_1", object: "customer" } } });
    expect(await deliver(s.connect, body("evt_test_gone"))).toEqual({ status: 200, message: "not_found" });
    expect(await deliver(s.connect, body("evt_test_2", "customer.created"))).toEqual({ status: 200, message: "ignored" });
    expect(await count("transactions")).toBe(0);
  });

  it("refunds and disputes: their balance transactions are read from the event's object", async () => {
    const s = records();
    const REFUND = { ...PAYMENT, id: "txn_test_ref1", amount: -500, fee: 0, net: -500, reporting_category: "refund", type: "refund", source: "re_test_1" };
    const DISPUTE = { ...PAYMENT, id: "txn_test_dp1", amount: -2000, fee: 1500, net: -3500, reporting_category: "dispute", type: "adjustment", source: "dp_test_1" };
    s.sponsor.balanceTransactions!.push(REFUND, DISPUTE);
    s.sponsor.events!.push(
      { id: "evt_test_r", type: "refund.created", data: { object: { id: "re_test_1", object: "refund", balance_transaction: "txn_test_ref1" } } },
      { id: "evt_test_d", type: "charge.dispute.funds_withdrawn", data: { object: { id: "dp_test_1", object: "dispute", balance_transactions: [{ id: "txn_test_dp1" }] } } },
    );
    await deliver(s.connect, body("evt_test_r", "refund.created"));
    await deliver(s.connect, body("evt_test_d", "charge.dispute.funds_withdrawn"));
    expect(await stripeRows()).toEqual([
      { external_id: "txn_test_dp1", amount_cents: -2000, description: "Stripe 爭議款" },
      { external_id: "txn_test_dp1:fee", amount_cents: -1500, description: "Stripe 手續費" },
      { external_id: "txn_test_ref1", amount_cents: -500, description: "Stripe 退款" },
    ]);
  });

  it("Stripe's API fails: 500, the event is not recorded, and Stripe's retry succeeds", async () => {
    const s = records();
    const down: StripeConnect = (a) => ({ ...s.connect(a), event: async () => { throw new Error("Stripe API 回應 500"); } });
    expect(await deliver(down, body())).toMatchObject({ status: 500 });
    expect(await count("webhook_events")).toBe(0);
    expect(await deliver(s.connect, body())).toMatchObject({ status: 200, message: "ingested" });
    expect(await count("transactions")).toBe(2);
  });

  it("unprocessed requests are capped per day, together with Mercury's", async () => {
    const s = records();
    for (let i = 0; i < MAX_UNPROCESSED_PER_DAY + 10; i++) await deliver(s.connect, body(), { signature: "t=1,v1=00" });
    expect(await count("webhook_events")).toBe(MAX_UNPROCESSED_PER_DAY);
  });

  it("skips Access but not the other checks: another method or path still needs sign-in", async () => {
    const s = records();
    const configured = { ...E, ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "aud" };
    expect((await deliver(s.connect, body(), { env: configured })).status).toBe(200);
    const app = withStripe(s.connect);
    expect((await app.request(URL_(), { method: "GET" }, configured)).status).toBe(403);
    expect((await app.request(`${URL_()}/x`, { method: "POST" }, configured)).status).toBe(403);
    expect((await app.request("https://ledger.example.com/webhooks/stripe", { method: "POST" }, configured)).status).toBe(403);
  });
});
