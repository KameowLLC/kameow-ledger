import { beforeEach, describe, expect, it } from "vitest";
import { MAX_UNPROCESSED_PER_DAY, eventTxns, noteUnprocessed, receive, signWebhook, verifySignature, type Sender } from "../src/webhook-delivery";
import { upsertSourceTxn } from "../src/ledger/write";
import { count, db, freshDb, one, src } from "./helpers";

beforeEach(freshDb);

// Made-up secrets and ids only (hard rule 10)
const SECRET = "whsec_test_delivery";
type Ev = { id: string };

/** A sender in memory: what it was asked to do is in `calls` */
function sender(over: Partial<Sender<string, Ev>> = {}) {
  const calls: string[] = [];
  const s: Sender<string, Ev> = {
    source: "stripe",
    secrets: [{ secret: SECRET, key: "acct_test_a" }],
    noSecret: "webhook 還沒設定密鑰，事件沒有處理",
    event: (body) => {
      calls.push("event");
      const id = (JSON.parse(body) as { id?: unknown }).id;
      return typeof id === "string" ? { id } : null;
    },
    ingest: async (key, ev) => {
      calls.push(`ingest:${key}:${ev.id}`);
      return { type: "charge.succeeded", txnIds: ["txn_test_1", "txn_test_2"], outcome: "ingested" };
    },
    failure: (key, ev) => `delivery ${ev.id} for ${key}`,
    ...over,
  };
  return { s, calls };
}
const body = (id = "evt_test_1") => JSON.stringify({ id, amount: 999999 });
const signed = async (b: string, secret = SECRET) => signWebhook(secret, b, Math.floor(Date.now() / 1000));

describe("one webhook delivery, whichever sender", () => {
  it("the shared t=…,v1=… signature: within 300 seconds, any of several v1, Stripe's v0 ignored; refuses another secret, a changed body, an old time, no header, garbage", async () => {
    const NOW = 1_800_000_000;
    const sig = await signWebhook(SECRET, "x", NOW);
    expect(await verifySignature(SECRET, sig, "x", NOW + 300)).toBe(true);
    expect(await verifySignature(SECRET, sig, "x", NOW - 300)).toBe(true);
    expect(await verifySignature(SECRET, `${sig},v0=ignored`, "x", NOW)).toBe(true);
    const old = (await signWebhook("whsec_test_old", "x", NOW)).split(",")[1];
    expect(await verifySignature(SECRET, `t=${NOW},${old},${sig.split(",")[1]}`, "x", NOW)).toBe(true);
    expect(await verifySignature("whsec_test_other", sig, "x", NOW)).toBe(false);
    expect(await verifySignature(SECRET, sig, "x", NOW + 301)).toBe(false);
    expect(await verifySignature(SECRET, sig, "y", NOW)).toBe(false);
    expect(await verifySignature(SECRET, null, "x", NOW)).toBe(false);
    expect(await verifySignature(SECRET, "garbage", "x", NOW)).toBe(false);
  });

  it("with no secret nothing is read or ingested: answered 200 and noted", async () => {
    const { s, calls } = sender({ secrets: [] });
    expect(await receive(db(), s, body(), await signed(body()))).toEqual({ status: 200, message: "webhook 還沒設定密鑰，事件沒有處理" });
    expect(calls).toEqual([]);
    expect(await one("SELECT event_type, source FROM webhook_events")).toEqual({ event_type: "no_secret", source: "stripe" });
  });

  it("a bad signature is refused before the body is read; the key of the secret that signed it is the ingest's", async () => {
    const { s, calls } = sender({ secrets: [{ secret: "whsec_test_other", key: "acct_test_b" }, { secret: SECRET, key: "acct_test_a" }] });
    expect(await receive(db(), s, body(), await signed(body(), "whsec_test_wrong"))).toEqual({ status: 401, message: "簽章不對" });
    expect(calls).toEqual([]);
    expect(await receive(db(), s, body(), await signed(body()))).toEqual({ status: 200, message: "ingested" });
    expect(calls).toEqual(["event", "ingest:acct_test_a:evt_test_1"]);
  });

  it("an event seen before is not ingested again", async () => {
    const { s, calls } = sender();
    await receive(db(), s, body(), await signed(body()));
    expect(await receive(db(), s, body(), await signed(body()))).toEqual({ status: 200, message: "重複的事件，已處理過" });
    expect(calls.filter((c) => c.startsWith("ingest"))).toHaveLength(1);
    expect(await count("webhook_events")).toBe(1);
  });

  it("an ingest that fails answers 500 and records nothing, so the retry is processed", async () => {
    let fail = true;
    const { s } = sender({ ingest: async () => { if (fail) throw new Error("API 500"); return { type: "t", txnIds: [], outcome: "ingested" }; } });
    expect(await receive(db(), s, body(), await signed(body()))).toEqual({ status: 500, message: "處理失敗，請重送" });
    expect(await count("webhook_events")).toBe(0);
    fail = false;
    expect(await receive(db(), s, body(), await signed(body()))).toMatchObject({ status: 200 });
  });

  it("a refusal before or inside the ingest is noted, not recorded as an event", async () => {
    const before = sender({ admit: async () => ({ status: 404, message: "不認得的 Stripe 帳戶" }) });
    expect(await receive(db(), before.s, body(), await signed(body()))).toEqual({ status: 404, message: "不認得的 Stripe 帳戶" });
    expect(before.calls).toEqual([]);
    const inside = sender({ ingest: async () => ({ refused: { status: 401, message: "簽章不是這個 Stripe 帳戶的" } }) });
    expect(await receive(db(), inside.s, body(), await signed(body()))).toEqual({ status: 401, message: "簽章不是這個 Stripe 帳戶的" });
    expect((await db().prepare("SELECT event_type FROM webhook_events").all<{ event_type: string }>()).results.map((r) => r.event_type)).toEqual(["rejected", "rejected"]);
  });

  it("signed but not an event: answered, not recorded", async () => {
    const { s } = sender();
    expect(await receive(db(), s, "{}", await signed("{}"))).toEqual({ status: 200, message: "不是事件，略過" });
    expect(await count("webhook_events")).toBe(0);
  });

  it("unprocessed requests of a kind are noted up to the day's cap, the senders together", async () => {
    const { s } = sender({ secrets: [] });
    for (let i = 0; i < MAX_UNPROCESSED_PER_DAY + 5; i++) await receive(db(), { ...s, source: i % 2 ? "stripe" : "mercury" }, body(), null);
    expect(await count("webhook_events")).toBe(MAX_UNPROCESSED_PER_DAY);
  });

  // An empty POST needs no signature, so anyone can send a day's worth of them
  it("a kind at its cap leaves the others room: a flood of empty requests hides no refused one", async () => {
    for (let i = 0; i < MAX_UNPROCESSED_PER_DAY + 5; i++) await noteUnprocessed(db(), "verify", { status: 200, message: "驗證請求" }, "mercury");
    const { s } = sender();
    expect(await receive(db(), s, body(), await signed(body(), "whsec_test_wrong"))).toMatchObject({ status: 401 });
    expect(await count("webhook_events WHERE event_type = 'verify'")).toBe(MAX_UNPROCESSED_PER_DAY);
    expect(await count("webhook_events WHERE event_type = 'rejected'")).toBe(1);
  });

  it("the record names the 交易 an event is about, and the 紀錄 page finds them by it", async () => {
    await db().prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date) VALUES ('stripe_acct_test_a', 'Example Stripe', 'bank', 'stripe', 'stripe', 'acct_test_a', '2025-03-01')").run();
    const { id: T1 } = await upsertSourceTxn(db(), src({ source: "stripe", account_id: "stripe_acct_test_a", external_id: "txn_test_2" }));
    const { s } = sender();
    await receive(db(), s, body(), await signed(body()));
    const row = (await one<{ source: string; resource_id: string | null }>("SELECT source, resource_id FROM webhook_events"))!;
    expect(await eventTxns(db(), [{ source: row.source, resourceId: row.resource_id }])).toEqual([[
      { id: "txn_test_1", txn: null },
      { id: "txn_test_2", txn: T1 },
    ]]);
  });

  it("a Mercury row (and an old one with no source) links its one transaction id; a Stripe id of the same text does not match it", async () => {
    const { id: M1 } = await upsertSourceTxn(db(), src({ external_id: "mtx_test_1" }));
    expect(await eventTxns(db(), [
      { source: "mercury", resourceId: "mtx_test_1" },
      { source: null, resourceId: "mtx_test_1" },
      { source: "mercury", resourceId: "mtx_test_gone" },
      { source: "stripe", resourceId: "mtx_test_1" },
      { source: "mercury", resourceId: null },
    ])).toEqual([
      [{ id: "mtx_test_1", txn: M1 }],
      [{ id: "mtx_test_1", txn: M1 }],
      [{ id: "mtx_test_gone", txn: null }],
      [{ id: "mtx_test_1", txn: null }],
      [],
    ]);
  });
});
