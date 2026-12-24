import { describe, expect, it } from "vitest";
import { httpMercury, memoryMercury, startAt, type MercuryTxn, type SourceAccount, type TreasuryTxn } from "../src/sync/mercury-source";
import { mercuryFacts } from "../src/sync/mercury-facts";
import { urlOf } from "./helpers";

const ENV = { MERCURY_API_TOKEN: "secret-token:test" };
const A1: SourceAccount = { id: "A1", type: "deposit", name: "Checking", createdAt: "2025-06-01T12:00:00Z", balanceCents: 0, closed: false };
const C1: SourceAccount = { id: "C1", type: "credit", name: null, createdAt: "2025-07-01T12:00:00Z", balanceCents: 0, closed: false };
const T1: SourceAccount = { id: "T1", type: "treasury", name: null, createdAt: "2025-08-01T12:00:00Z", balanceCents: 0, closed: false };

function mtx(id: string, over: Partial<MercuryTxn> = {}): MercuryTxn {
  return { id, accountId: "A1", amount: -49, status: "sent", kind: "debitCardTransaction", createdAt: "2026-03-10T18:00:00Z", postedAt: "2026-03-11T18:00:00Z", counterpartyName: "GitHub", bankDescription: "GITHUB.COM", ...over };
}
const many = (n: number, prefix: string, over: Partial<MercuryTxn> = {}) => Array.from({ length: n }, (_, i) => mtx(`${prefix}${i}`, over));
const ttx = (id: string, amount: number, balance: number, over: Partial<TreasuryTxn> = {}): TreasuryTxn =>
  ({ id, type: "interestPosted", accountId: "T1", description: "interest", amount, balance, canonicalDay: "2026-03-05", ...over });

/**
 * Mercury's API, faked: `answer` gets each URL asked for and returns the JSON body, a status code, or undefined (404).
 * Every URL is kept in `urls`.
 */
function api(answer: (url: URL) => unknown) {
  const urls: URL[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(urlOf(input));
    urls.push(url);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer secret-token:test");
    const body = answer(url);
    if (body === undefined) return new Response("not found", { status: 404 });
    if (typeof body === "number") return new Response("boom", { status: body });
    return Response.json(body);
  }) as typeof fetch;
  return { f, urls, paths: () => urls.map((u) => u.pathname) };
}
const params = (u: URL) => Object.fromEntries(u.searchParams);

describe("Mercury 的 API（httpMercury）", () => {
  it("帳戶：三個列表合在一起；關閉的標出來，別人的帳戶不算；信用卡和 Treasury 也出現在 /accounts 時只算一次", async () => {
    const acct = (id: string, over: object = {}) => ({ id, name: `Mercury ${id}`, status: "active", type: "mercury", kind: "checking", createdAt: "2025-06-01T12:00:00Z", currentBalance: 9.51, availableBalance: 9.51, ...over });
    const sub = (id: string, currentBalance: number) => ({ id, status: "active", createdAt: "2025-07-01T12:00:00Z", currentBalance, availableBalance: 0 });
    const m = api((u) => ({
      "/api/v1/accounts": { accounts: [acct("A1", { nickname: "Ops" }), acct("A2"), acct("X9", { type: "recipient" }), acct("D1", { status: "deleted" }), acct("C1"), acct("T1")] },
      "/api/v1/credit": { accounts: [sub("C1", -10.5), { ...sub("C2", 0), status: "deleted" }] },
      "/api/v1/treasury": { accounts: [sub("T1", 1005.81)] },
    })[u.pathname]);
    const { accounts, notListed } = await httpMercury(ENV, m.f).accounts();
    expect(accounts.map(({ id, type, name, balanceCents, closed }) => ({ id, type, name, balanceCents, closed }))).toEqual([
      { id: "A1", type: "deposit", name: "Ops", balanceCents: 951, closed: false },
      { id: "A2", type: "deposit", name: "Mercury A2", balanceCents: 951, closed: false },
      { id: "D1", type: "deposit", name: "Mercury D1", balanceCents: 951, closed: true },
      // The second sign assumption: what is owed on the card is negative, as the ledger signs it
      { id: "C1", type: "credit", name: null, balanceCents: -1050, closed: false },
      { id: "C2", type: "credit", name: null, balanceCents: 0, closed: true },
      { id: "T1", type: "treasury", name: null, balanceCents: 100581, closed: false },
    ]);
    expect(notListed).toEqual([]);
    expect(m.paths()).toEqual(["/api/v1/accounts", "/api/v1/credit", "/api/v1/treasury"]);
  });

  it("沒有列出的種類另外說明：信用卡、Treasury 回 404，或是一個銀行帳戶都沒有；空的信用卡列表就是沒有信用卡", async () => {
    const m = api((u) => ({ "/api/v1/accounts": { accounts: [] }, "/api/v1/credit": { accounts: [] } })[u.pathname]);
    expect(await httpMercury(ENV, m.f).accounts()).toEqual({ accounts: [], notListed: ["deposit", "treasury"] });
  });

  it("連帳戶列表都是 404 就是失敗，不是沒有帳戶", async () => {
    await expect(httpMercury(ENV, api(() => undefined).f).accounts()).rejects.toThrow(/^Mercury API 回應 404$/);
  });

  it("a page that is not found is a failure, not the end of the listing; for a closed account there is no more to read", async () => {
    const m = api(() => undefined);
    for (const a of [A1, C1, T1]) {
      await expect(httpMercury(ENV, m.f).page(a, startAt("2026-03-01"))).rejects.toThrow(/^Mercury API 回應 404$/);
      expect(await httpMercury(ENV, m.f).page({ ...a, closed: true }, startAt("2026-03-01"))).toMatchObject({ entries: [], next: null });
      // However it refuses a closed one; not when it is the token, the pace, or Mercury itself
      for (const status of [400, 403, 410]) expect(await httpMercury(ENV, api(() => status).f).page({ ...a, closed: true }, startAt("2026-03-01"))).toMatchObject({ entries: [], next: null });
      for (const status of [401, 429, 500]) await expect(httpMercury(ENV, api(() => status).f).page({ ...a, closed: true }, startAt("2026-03-01"))).rejects.toThrow(`Mercury API 回應 ${status}`);
    }
  });

  it("銀行帳戶：依建立日篩、從舊到新、用 offset 分頁；不滿一頁就是最後一頁", async () => {
    const m = api((u) => ({ transactions: u.searchParams.get("offset") === "0" ? many(100, "a") : many(5, "b") }));
    const source = httpMercury(ENV, m.f);
    const first = await source.page(A1, startAt("2026-03-01"));
    expect(first.entries).toHaveLength(100);
    expect(first.next).not.toBeNull();
    const second = await source.page(A1, first.next!);
    expect(second.entries.map((e) => e.txn.external_id)).toEqual(["b0", "b1", "b2", "b3", "b4"]);
    expect(second.next).toBeNull();
    expect(m.paths()).toEqual(["/api/v1/account/A1/transactions", "/api/v1/account/A1/transactions"]);
    expect(params(m.urls[0])).toEqual({ limit: "100", order: "asc", start: "2026-03-01", end: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), offset: "0" });
    expect(params(m.urls[1])).toMatchObject({ start: "2026-03-01", offset: "100" });
  });

  it("信用卡：沒有自己的列表，從全部交易裡用帳戶 ID 篩，用上一頁最後一筆的 ID 分頁", async () => {
    const m = api((u) => ({ transactions: u.searchParams.has("start_after") ? many(3, "y", { accountId: "C1" }) : many(100, "x", { accountId: "C1" }) }));
    const source = httpMercury(ENV, m.f);
    const first = await source.page(C1, startAt("2026-03-01"));
    const second = await source.page(C1, first.next!);
    expect(second.next).toBeNull();
    expect(m.paths()).toEqual(["/api/v1/transactions", "/api/v1/transactions"]);
    expect(params(m.urls[0])).toEqual({ limit: "100", order: "asc", start: "2026-03-01", end: expect.any(String), accountId: "C1" });
    expect(params(m.urls[1])).toMatchObject({ accountId: "C1", start_after: "x99" });
  });

  it("Treasury：新的在前、不能依日期篩，用整數游標分頁；沒有下一個游標就是最後一頁", async () => {
    const m = api((u) => (u.searchParams.has("cursor") ? { transactions: [ttx("old", 1, 1)], cursor: null } : { transactions: [ttx("new", 1, 2)], cursor: 7 }));
    const source = httpMercury(ENV, m.f);
    const first = await source.page(T1, startAt("2026-03-01"));
    const second = await source.page(T1, first.next!);
    expect([...first.entries, ...second.entries].map((e) => e.txn.external_id)).toEqual(["treasury:new", "treasury:old"]);
    expect(second.next).toBeNull();
    expect(m.paths()).toEqual(["/api/v1/treasury/T1/transactions", "/api/v1/treasury/T1/transactions"]);
    expect(params(m.urls[0])).toEqual({ limit: "100", order: "desc" });
    expect(params(m.urls[1])).toEqual({ limit: "100", order: "desc", cursor: "7" });
  });

  it("用 ID 查一筆：查不到（404）是 null；其他錯誤丟出狀態碼；沒設 token 就不打 API", async () => {
    const m = api((u) => ({ "/api/v1/transaction/t1": mtx("t1"), "/api/v1/transaction/broken": 500 })[u.pathname]);
    const source = httpMercury(ENV, m.f);
    expect((await source.txn("t1"))!.txn).toMatchObject({ external_id: "t1", amount_cents: -4900 });
    expect(await source.txn("gone")).toBeNull();
    // The error says what was read, not Mercury's id: it reaches a 警示 the AI 指令 reads
    await expect(source.txn("broken")).rejects.toThrow(/^Mercury API 回應 500$/);
    await expect(source.txn("a/b")).resolves.toBeNull();
    expect(m.paths().at(-1)).toBe("/api/v1/transaction/a%2Fb");
    const none = api(() => ({}));
    await expect(httpMercury({}, none.f).accounts()).rejects.toThrow("MERCURY_API_TOKEN");
    expect(none.urls).toHaveLength(0);
  });

  it("設了 MERCURY_API_BASE 就打那個位址（staging 接沙盒），沒設就打正式環境", async () => {
    const m = api(() => ({ accounts: [] }));
    await httpMercury({ ...ENV, MERCURY_API_BASE: "https://api-sandbox.mercury.com/api/v1/" }, m.f).accounts();
    expect(new Set(m.urls.map((u) => u.origin))).toEqual(new Set(["https://api-sandbox.mercury.com"]));
    expect(m.paths().every((p) => p.startsWith("/api/v1/") && !p.startsWith("/api/v1//"))).toBe(true);
    m.urls.length = 0;
    await httpMercury(ENV, m.f).accounts();
    expect(new Set(m.urls.map((u) => u.origin))).toEqual(new Set(["https://api.mercury.com"]));
  });
});

describe("Mercury 的資料換成帳上的樣子（兩個 adapter 共用）", () => {
  const entry = async (m: MercuryTxn) => (await memoryMercury({ txns: [m] }).txn(m.id))!.txn;

  it("金額轉成分沒有誤差、正負號不變、日期換算成懷俄明州時間", async () => {
    const t = await entry(mtx("t1", { amount: -1234.56, postedAt: "2026-03-01T05:30:00Z" }));
    expect(t).toMatchObject({ source: "mercury", external_id: "t1", status: "posted", amount_cents: -123456, date: "2026-02-28" }); // UTC 3/1 05:30 是丹佛 2/28 晚上
    expect((await entry(mtx("t2", { amount: 0.07 }))).amount_cents).toBe(7);
    expect((await entry(mtx("t3", { amount: 1005.3 }))).amount_cents).toBe(100530);
  });

  it("postedAt 是 0001-01-01 這種零時間時，改用建立時間", async () => {
    const t = await entry(mtx("z", { createdAt: "2026-11-11T16:03:19Z", postedAt: "0001-01-01T00:00:00Z" }));
    expect(t).toMatchObject({ status: "posted", date: "2026-11-11", source_ts: "2026-11-11T16:03:19Z" });
  });

  it("狀態：pending 用建立日；取消、失敗、沖回、被擋下都是作廢", async () => {
    expect(await entry(mtx("a", { status: "pending", postedAt: null }))).toMatchObject({ status: "pending", date: "2026-03-10" });
    for (const s of ["cancelled", "failed", "reversed", "blocked"] as const) expect((await entry(mtx("a", { status: s }))).status).toBe("void");
  });

  it("描述把銀行描述、對外備註、Mercury 備註接起來；原始資料原樣保存", async () => {
    const m = mtx("d", { externalMemo: "INV-7", note: "office" });
    expect(await entry(m)).toMatchObject({ payee_raw: "GitHub", description: "GITHUB.COM | INV-7 | office", raw_json: JSON.stringify(m) });
  });

  it("看不懂的時間原樣留著，讓帳本擋下來記警示（不讓整次同步失敗）", async () => {
    expect((await entry(mtx("x", { postedAt: "garbage", createdAt: "garbage" }))).date).toBe("garbage");
  });

  it("信用卡消費是正數（第一個正負號假設）：讀到就丟錯，不交給帳本；退款和作廢的不算", async () => {
    const bad = mtx("c1", { accountId: "C1", kind: "creditCardTransaction", amount: 49 });
    await expect(memoryMercury({ txns: [bad] }).page(C1, startAt("2026-03-01"))).rejects.toThrow("一筆信用卡消費（GitHub、$49.00、2026-03-10）是正數，和預期的正負號相反");
    await expect(memoryMercury({ txns: [bad] }).page(C1, startAt("2026-03-01"))).rejects.not.toThrow("c1");
    await expect(memoryMercury({ txns: [bad] }).txn("c1")).rejects.toThrow("正負號");
    const m = api(() => ({ transactions: [bad] }));
    await expect(httpMercury(ENV, m.f).page(C1, startAt("2026-03-01"))).rejects.toThrow("正負號");
    const fine = [mtx("r", { accountId: "C1", kind: "creditCardCredit", amount: 20 }), mtx("v", { accountId: "C1", kind: "creditCardTransaction", amount: 49, status: "cancelled" })];
    expect((await memoryMercury({ txns: fine }).page(C1, startAt("2026-03-01"))).entries).toHaveLength(2);
  });

  it("Treasury：ID 加前綴、日期取 canonicalDay 那一天、看不懂的日期原樣留著", async () => {
    const page = await memoryMercury({ treasuryTxns: [
      ttx("u1", 1000.01, 5, { type: "maturityPosted", description: "T-Bill", security: "912797XX", canonicalDay: "2026-02-28" }),
      ttx("u2", 1, 4, { canonicalDay: "2026-03-05T00:00:00Z" }),
      ttx("u3", 1, 3, { canonicalDay: "not a date" }),
    ] }).page(T1, startAt("2026-01-01"));
    expect(page.entries.map((e) => mercuryFacts(e.txn.raw_json).kind)).toEqual(["maturityPosted", "interestPosted", "interestPosted"]);
    expect(page.entries[0].txn).toMatchObject({ external_id: "treasury:u1", date: "2026-02-28", amount_cents: 100001, description: "T-Bill | 912797XX", status: "posted", payee_raw: "Mercury Treasury" });
    expect(page.entries.map((e) => e.txn.date)).toEqual(["2026-02-28", "2026-03-05", "not a date"]);
  });

  it("Treasury 每一頁都用附的餘額檢查金額（第三個正負號假設）：對不上的交給同步記警示", async () => {
    // Newest first: 100 in, then 40 out. The newest says +40 where its balances say -40.
    const fine = [ttx("b", -40, 60), ttx("a", 100, 100)];
    // Each 交易 but the oldest on the page is checked, by its external_id.
    expect((await memoryMercury({ treasuryTxns: fine }).page(T1, startAt(""))).amountCheck).toEqual([{ external_id: "treasury:b", mismatch: null }]);
    const flipped = [{ ...fine[0], amount: 40 }, fine[1]];
    expect((await memoryMercury({ treasuryTxns: flipped }).page(T1, startAt(""))).amountCheck).toEqual([{ external_id: "treasury:b", mismatch: flipped[0] }]);
  });
});

describe("記憶體裡的 Mercury（memoryMercury）", () => {
  it("和 API 一樣：銀行帳戶依建立日篩、一頁 100 筆；記下被問了什麼", async () => {
    const m = memoryMercury({ txns: [...many(150, "n"), mtx("early", { createdAt: "2026-02-01T18:00:00Z" }), mtx("card", { accountId: "C1" })] });
    const first = await m.page(A1, startAt("2026-03-01"));
    const second = await m.page(A1, first.next!);
    expect([first.entries.length, second.entries.length, second.next]).toEqual([100, 50, null]);
    expect(await m.txn("early")).not.toBeNull();
    expect(m.reads).toEqual([{ page: "A1", since: "2026-03-01" }, { page: "A1", since: "2026-03-01" }, { txn: "early" }]);
  });
});
