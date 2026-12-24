import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import { memoryMercury, type MercurySource, type MercuryTxn } from "../src/sync/mercury-source";
import { pruneWebhookEvents, signWebhook, MAX_UNPROCESSED_PER_DAY } from "../src/webhook-delivery";
import { envWith, mercuryWebhook } from "./env";
import { count, db, freshDb, html, one, withMercury } from "./helpers";

const SECRET = mercuryWebhook.MERCURY_WEBHOOK_SECRET;
// No MERCURY_API_TOKEN: the site asks the Mercury each test gives it, never the API
const E = envWith(mercuryWebhook);
const WEBHOOK_URL = "https://ledger.example.com/webhooks/mercury";

beforeEach(async () => {
  await freshDb();
  await db().batch([
    db().prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date) VALUES ('mercury_A1', 'Checking', 'bank', 'deposit', 'mercury', 'A1', '2025-01-01')"),
    db().prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date) VALUES ('mercury_C1', 'Card', 'bank', 'credit', 'mercury', 'C1', '2025-01-01')"),
  ]);
});

function mtx(id: string, over: Partial<MercuryTxn> = {}): MercuryTxn {
  return { id, accountId: "A1", amount: -49, status: "sent", kind: "debitCardTransaction", createdAt: "2026-03-10T18:00:00Z", postedAt: "2026-03-11T18:00:00Z", counterpartyName: "GitHub", bankDescription: "GITHUB.COM", ...over };
}

/** Mercury in memory, holding these 交易 */
const mercury = (...txns: MercuryTxn[]) => memoryMercury({ txns });
/** The 交易 a Mercury in memory was asked for by id */
const asked = (m: ReturnType<typeof memoryMercury>) => m.reads.flatMap((r) => ("txn" in r ? [r.txn] : []));

afterEach(() => vi.restoreAllMocks());

const event = (id: string, resourceId: string, resourceType = "transaction", operationType = "create") =>
  JSON.stringify({ id, resourceType, resourceId, operationType, resourceVersion: 1, occurredAt: "2026-03-10T18:00:00Z", changedPaths: [], mergePatch: {}, previousValues: {} });

/**
 * POSTs to the webhook route as Mercury does, with `source` as the site's Mercury. Signed now with SECRET, unless another
 * secret or a signature (null: none) is given.
 */
async function deliver(source: MercurySource, body: string, opts: { secret?: string; signature?: string | null; env?: object } = {}) {
  const signature = opts.signature !== undefined ? opts.signature : await signWebhook(opts.secret ?? SECRET, body, Math.floor(Date.now() / 1000));
  const res = await withMercury(source).request(WEBHOOK_URL, { method: "POST", body, headers: signature ? { "Mercury-Signature": signature } : {} }, opts.env ?? E);
  return { status: res.status, message: await res.text() };
}

describe("簽章", () => {
  it("Mercury 的驗證請求（空內容、沒有簽章）在設了密鑰之後也回 200，而且什麼都不做", async () => {
    const m = mercury();
    expect(await deliver(m, "", { signature: null })).toMatchObject({ status: 200 });
    expect(m.reads).toHaveLength(0);
    // 有內容但沒有簽章仍然擋下來
    expect(await deliver(m, event("e1", "t1"), { signature: null })).toMatchObject({ status: 401 });
  });

  it("沒設定密鑰時回 200 讓 Mercury 的驗證通過，但不處理也不查 Mercury", async () => {
    const m = mercury(mtx("t1"));
    const r = await deliver(m, event("e1", "t1"), { signature: null, env });
    expect(r.status).toBe(200);
    expect(m.reads).toHaveLength(0);
    // 只記一筆「還沒設密鑰」給紀錄頁看，不算真正的事件
    expect(await env.DB.prepare("SELECT event_type, outcome FROM webhook_events").all().then((r) => r.results)).toEqual([{ event_type: "no_secret", outcome: expect.stringContaining("200") }]);
  });

  it("驗證、被拒絕的請求會記下來給紀錄頁看，但每一種一天最多 50 筆", async () => {
    const m = mercury();
    await deliver(m, "", { signature: null });
    await deliver(m, event("e9", "t9"), { signature: "t=1,v1=bad" });
    const rows = (await env.DB.prepare("SELECT event_type FROM webhook_events ORDER BY event_type").all<{ event_type: string }>()).results.map((r) => r.event_type);
    expect(rows).toEqual(["rejected", "verify"]);
    for (let i = 0; i < 60; i++) await deliver(m, "", { signature: null });
    expect(await count("webhook_events WHERE event_type = 'verify'")).toBe(MAX_UNPROCESSED_PER_DAY);
    // 空的請求誰都能送：灌滿了也不能讓後來被拒絕的請求沒有紀錄
    await deliver(m, event("e10", "t10"), { signature: "t=1,v1=bad" });
    expect(await count("webhook_events WHERE event_type = 'rejected'")).toBe(2);
  });
});

describe("處理事件（經過 POST /webhooks/mercury）", () => {
  it("新交易：用網站的 Mercury 查最新資料寫入、跑固定分類；同一個事件重送不會再查一次", async () => {
    const m = mercury(mtx("t1", { kind: "internalTransfer" }));
    expect(await deliver(m, event("e1", "t1"))).toEqual({ status: 200, message: "ingested" });
    expect(await one("SELECT account_id, amount_cents, status, category_code FROM transactions WHERE external_id = 't1'")).toEqual({ account_id: "mercury_A1", amount_cents: -4900, status: "posted", category_code: "8000" });
    expect(await deliver(m, event("e1", "t1"))).toMatchObject({ status: 200 });
    expect(asked(m)).toEqual(["t1"]);
    expect(await count("webhook_events")).toBe(1);
  });

  it("交易更新（pending → 已入帳）：照最新狀態更新，不重複建立", async () => {
    await deliver(mercury(mtx("t1", { status: "pending", postedAt: null })), event("e1", "t1"));
    await deliver(mercury(mtx("t1")), event("e2", "t1", "transaction", "update"));
    expect(await count("transactions WHERE external_id = 't1'")).toBe(1);
    expect(await one("SELECT status, txn_date FROM transactions WHERE external_id = 't1'")).toEqual({ status: "posted", txn_date: "2026-03-11" });
  });

  it("還沒建立的帳戶、查不到的交易、餘額事件：回 200，不寫入", async () => {
    const m = mercury(mtx("t9", { accountId: "NEW" }));
    expect(await deliver(m, event("e1", "t9"))).toEqual({ status: 200, message: "unknown_account" });
    expect(await deliver(m, event("e2", "gone"))).toEqual({ status: 200, message: "not_found" });
    expect(await deliver(m, event("e3", "A1", "checkingAccount", "update"))).toEqual({ status: 200, message: "ignored" });
    expect(asked(m)).toEqual(["t9", "gone"]);
    expect(await count("transactions")).toBe(0);
  });

  it("Mercury API 失敗：回 500、不記事件，重送時成功", async () => {
    const down: MercurySource = { ...mercury(), txn: async () => { throw new Error("Mercury API /transaction/t1 回應 500"); } };
    expect(await deliver(down, event("e1", "t1"))).toMatchObject({ status: 500 });
    expect(await count("webhook_events")).toBe(0);
    expect(await deliver(mercury(mtx("t1")), event("e1", "t1"))).toMatchObject({ status: 200 });
    expect(await count("transactions WHERE external_id = 't1'")).toBe(1);
  });

  it("信用卡消費是正數：回 500，不寫入", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = await deliver(mercury(mtx("c1", { accountId: "C1", kind: "creditCardTransaction", amount: 49 })), event("e1", "c1"));
    expect(r.status).toBe(500);
    expect(await count("transactions")).toBe(0);
    // The log says which event failed and where in the code, never what the error says of the 交易 (payee, amount, day)
    const log = logged.mock.calls.flat().join("\n");
    expect(log).toMatch(/^webhook e1 failed: Error\n +at /);
    for (const x of ["GitHub", "49.00", "2026-03-10", "2026-03-11", "正數"]) expect(log, x).not.toContain(x);
  });

  it("簽章不對回 401；簽章對但不是事件回 200 並略過", async () => {
    expect(await deliver(mercury(), event("e1", "t1"), { secret: "wrong" })).toMatchObject({ status: 401 });
    // 簽章對但不是事件（Mercury 的驗證或測試請求）：回 200、不記錄
    expect(await deliver(mercury(), "not json")).toMatchObject({ status: 200 });
    expect(await deliver(mercury(), "{}")).toMatchObject({ status: 200 });
  });

  it("紀錄 says in words what became of each event: one a closed month kept out does not read as written", async () => {
    await deliver(mercury(mtx("t1")), event("e1", "t1"));
    await db().prepare("INSERT INTO period_locks (period, locked_at) VALUES ('2026-03', '2026-04-01T00:00:00Z')").run();
    expect(await deliver(mercury(mtx("t1", { amount: -59 })), event("e2", "t1", "transaction", "update"))).toEqual({ status: 200, message: "blocked" });
    const page = await html("/activity?tab=webhook");
    expect(page).toContain('<span class="chip ok">已寫入</span>');
    expect(page).toContain('<span class="chip warn">月份已關帳，沒寫入</span>');
    expect(page).not.toContain("ingested");
  });

  it("事件紀錄只留 30 天", async () => {
    await db().prepare("INSERT INTO webhook_events (id, event_type, outcome, received_at) VALUES ('old', 'x', 'ignored', '2026-01-01T00:00:00Z'), ('new', 'x', 'ignored', '2026-03-01T00:00:00Z')").run();
    expect(await pruneWebhookEvents(db(), Date.parse("2026-03-10T00:00:00Z"))).toEqual({ deleted: 1 });
    expect(await count("webhook_events WHERE id = 'new'")).toBe(1);
  });
});

describe("和每日補抓做一樣的檢查", () => {
  it("日期看不懂：不寫入、記警示（總覽看得到是哪一筆：帳戶、對象、金額、收到的日期），回報 bad_date", async () => {
    const r = await deliver(mercury(mtx("t1", { postedAt: "not a date", createdAt: "not a date" })), event("e1", "t1"));
    expect(r).toMatchObject({ status: 200, message: "bad_date" });
    expect(await count("transactions")).toBe(0);
    const alert = await one<{ ref: string; message: string }>("SELECT ref, message FROM alerts WHERE kind = 'bad_source_date' AND resolved_at IS NULL");
    const message = "Mercury 交易的日期「not a date」看不懂，沒有寫入：Checking，GitHub，-$49.00。需要調整同步程式。";
    expect(alert).toEqual({ ref: "t1", message });
    expect(await html("/")).toContain(message);
  });
});

describe("路由", () => {
  it("POST /webhooks/mercury 不需要登入但要簽章；其他方法和路徑照樣要登入", async () => {
    const body = event("e1", "A1", "checkingAccount", "update"); // 餘額事件不會查 Mercury
    const now = Math.floor(Date.now() / 1000);
    const req = (sig: string, method = "POST") => app.request(WEBHOOK_URL, { method, body: method === "POST" ? body : undefined, headers: { "Mercury-Signature": sig } }, E);
    expect((await req("t=1,v1=00")).status).toBe(401);
    const ok = await req(await signWebhook(SECRET, body, now));
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("ignored");
    expect((await req("x", "GET")).status).toBe(403);
    expect((await app.request(`${WEBHOOK_URL}/x`, { method: "POST" }, E)).status).toBe(403);
  });
});
