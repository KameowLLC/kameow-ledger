import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { runSync } from "../src/jobs";
import { runSyncRound, startSync, syncProgress } from "../src/sync-workflow";
import { syncMercury } from "../src/sync/mercury";
import { httpMercury, memoryMercury, type MercurySource, type MercuryTxn, type TreasuryTxn } from "../src/sync/mercury-source";
import { addDays } from "../src/lib/util";
import { voidMissingSourceTxn } from "../src/ledger/write";
import { openAlerts } from "../src/alerts";
import { envWith } from "./env";
import { count, db, fakeAi, fakeWorkflow, freshDb, lock, one, syncRequest, urlOf } from "./helpers";

beforeEach(async () => {
  await freshDb();
  await db().prepare("DELETE FROM money_accounts WHERE source = 'mercury'").run();
});

function mtx(id: string, over: Partial<MercuryTxn> = {}): MercuryTxn {
  return { id, accountId: "A1", amount: -49, status: "sent", kind: "debitCardTransaction", createdAt: "2026-03-10T18:00:00Z", postedAt: "2026-03-11T18:00:00Z", counterpartyName: "GitHub", bankDescription: "GITHUB.COM", ...over };
}

interface FakeState {
  balance: number;
  /** 交易 of the checking account A1 (and of the card C1, with accountId "C1") */
  txns: MercuryTxn[];
  /** The credit card C1 */
  credit?: { balance: number };
  /** Treasury T1: its 交易, newest first */
  treasury?: { balance: number; txns: TreasuryTxn[] };
  /** /accounts lists the card and Treasury too */
  listAllInAccounts?: boolean;
}

/** Mercury in memory: the checking account A1 and someone else's account; the card and Treasury when given. */
function mercury(state: FakeState) {
  const acct = (id: string, name: string, kind: string, createdAt: string, balance: number, type = "mercury") => ({ id, name, status: "active", type, kind, createdAt, currentBalance: balance, availableBalance: balance });
  return memoryMercury({
    accounts: [
      acct("A1", "Mercury Checking", "checking", "2025-06-01T12:00:00Z", state.balance),
      acct("X9", "Someone else", "checking", "2025-06-01T12:00:00Z", 1, "recipient"),
      ...(state.listAllInAccounts ? [acct("C1", "Credit", "creditCard", "2025-07-01T12:00:00Z", 0), acct("T1", "Treasury", "treasury", "2025-08-01T12:00:00Z", 0)] : []),
    ],
    credit: state.credit ? [{ id: "C1", status: "active", createdAt: "2025-07-01T12:00:00Z", currentBalance: state.credit.balance, availableBalance: 0 }] : [],
    treasury: state.treasury ? [{ id: "T1", status: "active", createdAt: "2025-08-01T12:00:00Z", currentBalance: state.treasury.balance, availableBalance: 0 }] : [],
    txns: state.txns,
    treasuryTxns: state.treasury?.txns ?? [],
  });
}

/** A Mercury whose API answers 500 to everything */
const down: MercurySource = {
  accounts: async () => { throw new Error("Mercury API /accounts 回應 500"); },
  page: async () => { throw new Error("Mercury API /account/A1/transactions 回應 500"); },
  txn: async () => { throw new Error("Mercury API /transaction 回應 500"); },
};

type Memory = ReturnType<typeof memoryMercury>;
/** The days the sync read an account's listing from, page by page */
const sinces = (m: Memory, account = "A1") => m.reads.flatMap((r) => ("page" in r && r.page === account ? [r.since] : []));
/** The 交易 the sync asked for one by one */
const asked = (m: Memory) => m.reads.flatMap((r) => ("txn" in r ? [r.txn] : []));
const position = async (account = "mercury_A1") => (await one<{ sync_position: string | null }>("SELECT sync_position FROM money_accounts WHERE id = ?", account))!.sync_position;

/**
 * Mercury's API through the real HTTP adapter, answering from `answers` by path (without /api/v1): an object is the JSON
 * body, a number a failing status, a missing path 404. The ids are long, so a test can tell that none reached a message.
 */
function mercuryApi(answers: Record<string, unknown>) {
  const f = (async (input: RequestInfo | URL) => {
    const body = answers[new URL(urlOf(input)).pathname.replace(/^\/api\/v1/, "")];
    if (body === undefined) return new Response("not found", { status: 404 });
    if (typeof body === "number") return new Response("boom", { status: body });
    return Response.json(body);
  }) as typeof fetch;
  return httpMercury({ MERCURY_API_TOKEN: "t" }, f);
}
const BANK = "acct-9f2e7155", CARD = "card-4c8d0522", TSY = "tsy-7d1e9a33";
const bankAccount = { id: BANK, name: "Example Checking", status: "active", type: "mercury", kind: "checking", createdAt: "2025-06-01T12:00:00Z", currentBalance: 0, availableBalance: 0 };
const subAccount = (id: string) => ({ id, status: "active", createdAt: "2025-07-01T12:00:00Z", currentBalance: 0, availableBalance: 0 });
/** The open job_failed 警示 of the Mercury sync: what 總覽 shows and system_status hands the AI 指令 */
const syncFailure = async () => (await one<{ message: string }>("SELECT message FROM alerts WHERE kind = 'job_failed' AND ref = 'mercury_sync' AND resolved_at IS NULL"))?.message ?? "";
const noAi = () => fakeAi({ classifier: async () => ({ model: "m", results: [] }) });

describe("Mercury 同步", () => {
  it("第一次同步：建立帳戶（期初 0、只收自己的帳戶）、匯入交易；再跑一次不會重複", async () => {
    const m = mercury({ balance: 951, txns: [mtx("t1", { amount: 1000, kind: "incomingDomesticWire" }), mtx("t2"), mtx("t3", { kind: "interestPayment", amount: 0 })] });
    const s1 = await syncMercury(db(), m, "2026-03-20");
    expect(s1).toMatchObject({ accounts: 1, seen: 3, inserted: 3, more: false });
    const acct = await one<{ opening_balance_cents: number; opening_date: string; source_balance_cents: number }>("SELECT * FROM money_accounts WHERE id = 'mercury_A1'");
    expect(acct).toMatchObject({ opening_balance_cents: 0, opening_date: "2025-06-01", source_balance_cents: 95100 });
    expect(await count("money_accounts WHERE source = 'mercury'")).toBe(1);
    expect(sinces(m)).toEqual(["2025-04-02"]); // 開戶日往前 60 天
    expect(await count("transactions WHERE category_code = '4900' AND classified_by = 'fixed'")).toBe(1);
    await db().prepare("UPDATE money_accounts SET last_synced_at = '2026-03-15T10:00:00Z'").run();
    const s2 = await syncMercury(db(), m, "2026-03-21");
    expect(sinces(m).at(-1)).toBe("2026-03-08"); // 上次同步日往前 7 天
    expect(s2).toMatchObject({ seen: 3, inserted: 0, updated: 0 });
    expect(await count("transactions")).toBe(3);
  });

  it("固定對應：內部轉帳和利息由交易類型決定分類，其他的等規則和 AI", async () => {
    await syncMercury(db(), mercury({ balance: 0, txns: [mtx("move", { kind: "internalTransfer" }), mtx("int", { kind: "interestPayment", amount: 1 }), mtx("card")] }), "2026-03-20");
    const rows = await env.DB.prepare("SELECT external_id, category_code, classified_by FROM transactions ORDER BY external_id").all();
    expect(rows.results).toEqual([
      { external_id: "card", category_code: "9999", classified_by: null },
      { external_id: "int", category_code: "4900", classified_by: "fixed" },
      { external_id: "move", category_code: "8000", classified_by: "fixed" },
    ]);
  });

  it("第一次匯入會抓到開戶前建立、開戶後才入帳的交易（例如支票存款），餘額一致", async () => {
    // 開戶日 2025-06-01；支票存款 30 天前建立、開戶當天入帳
    const deposit = mtx("chk", { kind: "checkDeposit", amount: 9.01, createdAt: "2025-05-02T16:03:19Z", postedAt: "2025-06-01T16:03:19Z" });
    const m = mercury({ balance: 9.01 - 0.49, txns: [deposit, mtx("card", { amount: -0.49, createdAt: "2025-06-02T12:00:00Z", postedAt: "2025-06-02T12:00:00Z" })] });
    await syncMercury(db(), m, "2025-06-10");
    expect(await count("transactions WHERE external_id = 'chk' AND status = 'posted' AND amount_cents = 901")).toBe(1);
    const acct = await one<{ source_balance_cents: number }>("SELECT source_balance_cents FROM money_accounts WHERE id = 'mercury_A1'");
    const book = await one<{ s: number }>("SELECT SUM(amount_cents) AS s FROM transactions WHERE account_id = 'mercury_A1' AND status = 'posted'");
    expect(book!.s).toBe(acct!.source_balance_cents);
  });

  it("a change a closed month kept out is written by the first sync after 解除關帳, however old the 交易 is", async () => {
    const at = { createdAt: "2026-02-01T18:00:00Z", postedAt: "2026-02-02T18:00:00Z" };
    await syncMercury(db(), mercury({ balance: -49, txns: [mtx("t1", at), mtx("t2", at)] }), "2026-02-03");
    await lock("2026-02");
    const m = mercury({ balance: -59, txns: [mtx("t1", { ...at, amount: -59 }), mtx("t2", at)] });
    await db().prepare("UPDATE money_accounts SET last_synced_at = '2026-02-05T10:00:00Z'").run();
    expect(await syncMercury(db(), m, "2026-03-20")).toMatchObject({ blocked: 1 });
    // While the month is closed, nothing asks for it again
    await syncMercury(db(), m, "2026-03-21");
    expect(asked(m)).toEqual([]);
    await db().prepare("DELETE FROM period_locks").run();
    expect(await syncMercury(db(), m, "2026-03-22")).toMatchObject({ updated: 1 });
    expect(asked(m)).toEqual(["t1"]);
    expect((await one<{ amount_cents: number }>("SELECT amount_cents FROM transactions WHERE external_id = 't1'"))!.amount_cents).toBe(-5900);
    expect(await count("alerts WHERE kind = 'locked_change' AND resolved_at IS NULL")).toBe(0);
    await syncMercury(db(), m, "2026-03-23");
    expect(asked(m)).toEqual(["t1"]);
  });

  it("超過 7 天還在 pending 的交易不會被誤作廢；Mercury 回 404 才作廢", async () => {
    const old = mtx("old", { status: "pending", postedAt: null, createdAt: "2026-02-01T18:00:00Z" });
    const gone = mtx("gone", { status: "pending", postedAt: null, createdAt: "2026-02-02T18:00:00Z" });
    await syncMercury(db(), mercury({ balance: 0, txns: [old, gone] }), "2026-02-03");
    expect(await count("transactions WHERE status = 'pending'")).toBe(2);
    // 一個月後：兩筆都在補抓範圍（7 天）之外。old 還在 Mercury，gone 已經查不到。
    await db().prepare("UPDATE money_accounts SET last_synced_at = '2026-03-10T10:00:00Z'").run();
    const m = mercury({ balance: 0, txns: [old] });
    const s = await syncMercury(db(), m, "2026-03-11");
    expect(s.voided_missing).toBe(1);
    expect(asked(m).sort()).toEqual(["gone", "old"]);
    expect((await one<{ status: string }>("SELECT status FROM transactions WHERE external_id = 'old'"))!.status).toBe("pending");
    expect((await one<{ status: string }>("SELECT status FROM transactions WHERE external_id = 'gone'"))!.status).toBe("void");
    // 作廢有紀錄；已經不是 pending 的不再作廢、不重複記
    const gid = (await one<{ id: string }>("SELECT id FROM transactions WHERE external_id = 'gone'"))!.id;
    expect(await count(`audit_log WHERE entity_id = '${gid}' AND action = 'void' AND actor = 'system'`)).toBe(1);
    expect(await voidMissingSourceTxn(db(), gid)).toBe(false);
    expect(await count(`audit_log WHERE entity_id = '${gid}' AND action = 'void'`)).toBe(1);
  });

  it("補抓範圍外的 pending 交易入帳了：用 ID 查到後更新", async () => {
    const p = mtx("p1", { status: "pending", postedAt: null, createdAt: "2026-02-01T18:00:00Z" });
    await syncMercury(db(), mercury({ balance: 0, txns: [p] }), "2026-02-03");
    await db().prepare("UPDATE money_accounts SET last_synced_at = '2026-03-10T10:00:00Z'").run();
    const posted = { ...p, status: "sent" as const, postedAt: "2026-03-09T18:00:00Z" };
    const m = mercury({ balance: -49, txns: [posted] });
    await syncMercury(db(), m, "2026-03-11");
    expect(sinces(m)).toEqual(["2026-03-03"]); // 建立日在範圍外，列表上沒有
    expect(asked(m)).toEqual(["p1"]);
    expect(await one("SELECT status, txn_date FROM transactions WHERE external_id = 'p1'")).toEqual({ status: "posted", txn_date: "2026-03-09" });
  });

  it("歷史匯入超過單次額度：記住位置（在帳戶上，不在設定裡），下次接著跑，不重複也不遺漏", async () => {
    const txns = Array.from({ length: 250 }, (_, i) => mtx(`h${String(i).padStart(3, "0")}`, { amount: -1 }));
    const m = mercury({ balance: -250, txns });
    const s1 = await syncMercury(db(), m, "2026-03-20");
    expect(s1).toMatchObject({ inserted: 100, more: true, pending_accounts: 1 });
    expect((await one<{ last_synced_at: string | null }>("SELECT last_synced_at FROM money_accounts WHERE id = 'mercury_A1'"))!.last_synced_at).toBeNull();
    expect(await position()).not.toBeNull();
    const s2 = await syncMercury(db(), m, "2026-03-20");
    expect(s2).toMatchObject({ inserted: 100, more: true });
    const s3 = await syncMercury(db(), m, "2026-03-20");
    expect(s3).toMatchObject({ inserted: 50, more: false, pending_accounts: 0 });
    expect(await position()).toBeNull();
    expect(await count("transactions")).toBe(250);
    expect(await count("(SELECT DISTINCT external_id FROM transactions)")).toBe(250);
    expect(new Set(sinces(m))).toEqual(new Set(["2025-04-02"])); // 接著跑的也是同一個列表
    expect(await count("settings WHERE key = 'mercury_cursors'")).toBe(0);
  });

  it("背景同步一輪一輪跑：數字累計在 sync_requests，歷史匯入和 AI 分類都做完才停", async () => {
    const txns = Array.from({ length: 250 }, (_, i) => mtx(`h${String(i).padStart(3, "0")}`, { amount: -1 }));
    const deps = { mercury: mercury({ balance: -250, txns }), ai: fakeAi({ classifier: async (items: { id: string }[]) => ({ model: "m", results: items.map((i) => ({ id: i.id, category_code: "6200", confidence: 0.9, reason: "r" })) }) }) };
    await syncRequest("q", new Date().toISOString());
    let rounds = 0;
    while (await runSyncRound(env, { id: "q", attempt: "q" }, deps)) {
      rounds++;
      expect(rounds).toBeLessThan(20);
      expect((await one<{ status: string }>("SELECT status FROM sync_requests WHERE id = 'q'"))!.status).toBe("running");
    }
    const r = await one<Record<string, unknown>>("SELECT * FROM sync_requests WHERE id = 'q'");
    expect(r).toMatchObject({ status: "done", round: rounds + 1, inserted: 250, pending_accounts: 0, ai_remaining: 0, sync_error: null, ai_error: null });
    expect(r!.round as number).toBeGreaterThanOrEqual(3); // 一輪最多匯入 100 筆
    expect(r!.classified).toBe(await count("transactions WHERE classified_by LIKE 'ai%'"));
    expect(r!.finished_at).not.toBeNull();
  });

  it("背景同步這輪沒有進展就停（例如 Mercury 失敗），錯誤記在 sync_requests", async () => {
    await syncRequest("q", new Date().toISOString());
    expect(await runSyncRound(env, { id: "q", attempt: "q" }, { mercury: down, ai: fakeAi({ classifier: async () => ({ model: "m", results: [] }) }) })).toBe(false);
    const r = await one<{ status: string; round: number; sync_error: string | null }>("SELECT status, round, sync_error FROM sync_requests WHERE id = 'q'");
    expect(r).toMatchObject({ status: "done", round: 1 });
    expect(r!.sync_error).toContain("500");
  });

  describe("立刻同步還在不在跑，從最後一次回報算（時間由測試給）", () => {
    const T0 = Date.parse("2026-03-20T15:00:00Z");
    const at = (minutes: number) => T0 + minutes * 60_000;
    /** A long first import: 250 transactions, 100 a round. */
    const history = () => ({
      mercury: mercury({ balance: -250, txns: Array.from({ length: 250 }, (_, i) => mtx(`h${String(i).padStart(3, "0")}`, { amount: -1 })) }),
      classifier: async (items: { id: string }[]) => ({ model: "m", results: items.map((i) => ({ id: i.id, category_code: "6200", confidence: 0.9, reason: "r" })) }),
    });

    it("開始 31 分鐘、但 25 分鐘時還回報過的，還在跑：不能再開第二個", async () => {
      const wf = fakeWorkflow<{ id: string }>();
      const S = envWith({ SYNC: wf.binding });
      const first = await startSync(S, "user", at(0));
      const run = { id: first.req.id, attempt: wf.created[0].id };
      expect(await runSyncRound(S, run, history(), () => at(25))).toBe(true);
      const second = await startSync(S, "user", at(31));
      expect(second).toMatchObject({ started: false, req: { id: first.req.id } });
      expect(wf.created).toHaveLength(1);
      expect(syncProgress(second.req, at(31))).toMatchObject({ running: true, failed: null });
      // 30 minutes without a report after that: it has stopped, and a new one can start
      expect(syncProgress(second.req, at(56))).toMatchObject({ running: false, failed: expect.stringContaining("沒有回報") });
      expect((await startSync(S, "user", at(56))).started).toBe(true);
      expect(wf.created).toHaveLength(2);
    });

    it("已經失敗、或太久沒回報的那一次，晚到的一輪不寫進去，也不再跑下一輪", async () => {
      // The Workflow could not be confirmed started, so the row failed; the Workflow runs anyway.
      const attempts: string[] = [];
      const create = async (o: { id: string }) => {
        attempts.push(o.id);
        throw new Error("busy");
      };
      const broken = envWith({ SYNC: { create } as unknown as typeof env.SYNC });
      const failed = (await startSync(broken, "user", at(0))).req;
      expect(failed).toMatchObject({ status: "failed", error: expect.stringContaining("busy") });
      expect(await runSyncRound(broken, { id: failed.id, attempt: attempts[0] }, history(), () => at(1))).toBe(false);
      expect(await one("SELECT status, round, inserted FROM sync_requests WHERE id = ?", failed.id)).toEqual({ status: "failed", round: 0, inserted: 0 });

      // An attempt that has been quiet for 31 minutes: its late round is not counted either.
      const wf = fakeWorkflow<{ id: string }>();
      const S = envWith({ SYNC: wf.binding });
      const quiet = (await startSync(S, "user", at(2))).req;
      expect(await runSyncRound(S, { id: quiet.id, attempt: wf.created[0].id }, history(), () => at(33))).toBe(false);
      expect(await one("SELECT round, inserted FROM sync_requests WHERE id = ?", quiet.id)).toEqual({ round: 0, inserted: 0 });
      // And an attempt never writes to a row that is not its own.
      const next = (await startSync(S, "user", at(34))).req;
      expect(await runSyncRound(S, { id: next.id, attempt: wf.created[0].id }, history(), () => at(35))).toBe(false);
      expect(await one("SELECT round FROM sync_requests WHERE id = ?", next.id)).toEqual({ round: 0 });
    });
  });

  it("Mercury API 失敗：記錄失敗和警示，後面的工作照常執行", async () => {
    const r = await runSync(env, { mercury: down, ai: fakeAi({ classifier: async () => ({ model: "m", results: [] }) }) });
    expect(r.sync.ok).toBe(false);
    expect(r.pair.ok).toBe(true);
    expect(await count("sync_runs WHERE job = 'mercury_sync' AND status = 'failed'")).toBe(1);
    expect(await count("alerts WHERE kind = 'job_failed' AND ref = 'mercury_sync'")).toBe(1);
  });

  it("整輪同步：匯入 → 規則和 AI 分類 → 餘額核對一致", async () => {
    const m = mercury({ balance: 951, txns: [mtx("t1", { amount: 1000, counterpartyName: "ACME Corp", kind: "incomingDomesticWire" }), mtx("t2")] });
    const r = await runSync(env, { mercury: m, ai: fakeAi({ classifier: async (items) => ({ model: "m", results: items.map((i) => ({ id: i.id, category_code: i.direction === "in" ? "4000" : "6200", confidence: 0.9, reason: "r" })) }) }) });
    expect(r.more).toBe(false);
    expect(r.ai.stats).toMatchObject({ classified: 2 });
    expect(r.balances.stats![0]).toMatchObject({ book_cents: 95100, source_cents: 95100, result: "matched" });
    expect(await count("alerts WHERE resolved_at IS NULL")).toBe(0);
  });

  it("網頁同步一輪只送 1 批給 AI，剩下的回報 remaining；指定 aiBatches 才多跑", async () => {
    const txns = Array.from({ length: 25 }, (_, i) => mtx(`b${i}`, { counterpartyName: `Shop ${i}`, bankDescription: `SHOP ${i}` }));
    const m = mercury({ balance: -0.49 * 25, txns });
    const calls: number[] = [];
    const classifier = async (items: { id: string }[]) => {
      calls.push(items.length);
      return { model: "m", results: items.map((i) => ({ id: i.id, category_code: "6200", confidence: 0.9, reason: "r" })) };
    };
    const r = await runSync(env, { mercury: m, ai: fakeAi({ classifier }) });
    expect(calls).toEqual([20]);
    expect(r.ai.stats).toMatchObject({ classified: 20, remaining: 5 });
    await runSync(env, { mercury: m, ai: fakeAi({ classifier }), aiBatches: 10 });
    expect(calls).toEqual([20, 5]);
  });

  it("已關帳月份的晚到交易照樣寫入，餘額仍然一致", async () => {
    await syncMercury(db(), mercury({ balance: 0, txns: [] }), "2026-04-01");
    await db().prepare("UPDATE money_accounts SET last_synced_at = '2026-03-12T10:00:00Z'").run();
    await lock("2026-03");
    await syncMercury(db(), mercury({ balance: -49, txns: [mtx("late")] }), "2026-04-03");
    expect(await one("SELECT txn_date, source_date FROM transactions WHERE external_id = 'late'")).toEqual({ txn_date: "2026-04-03", source_date: "2026-03-11" });
    expect(await count("alerts WHERE kind = 'late_arrival' AND resolved_at IS NULL")).toBe(1);
  });

  it("已關帳月份裡的交易被來源改了金額：不寫入、記警示，同步照常", async () => {
    await syncMercury(db(), mercury({ balance: -49, txns: [mtx("t1")] }), "2026-03-20");
    await db().prepare("UPDATE money_accounts SET last_synced_at = '2026-03-15T10:00:00Z'").run();
    await lock("2026-03");
    const s = await syncMercury(db(), mercury({ balance: -59, txns: [mtx("t1", { amount: -59 }), mtx("t2", { createdAt: "2026-04-01T18:00:00Z", postedAt: "2026-04-01T18:00:00Z" })] }), "2026-04-02");
    expect(s).toMatchObject({ blocked: 1, inserted: 1 });
    expect(await one("SELECT amount_cents FROM transactions WHERE external_id = 't1'")).toEqual({ amount_cents: -4900 });
    expect(await count("alerts WHERE kind = 'locked_change' AND resolved_at IS NULL")).toBe(1);
  });
});

/** Treasury 交易：從最舊到最新給金額，自動算每筆的餘額，回傳新的在前。 */
function treasuryLedger(items: [string, string, number][], start = 0): TreasuryTxn[] {
  let bal = start;
  const out = items.map(([id, type, amount], i) => {
    bal = Math.round((bal + amount) * 100) / 100;
    return { id, type, accountId: "T1", description: type, amount, balance: bal, canonicalDay: addDays("2026-03-01", i) };
  });
  return out.reverse();
}

describe("信用卡和 Treasury", () => {
  it("信用卡：建立帳戶、只匯入這張卡的交易；繳卡費兩邊都記成內部轉帳並配對；餘額核對一致", async () => {
    const txns = [
      mtx("pay-out", { amount: -300, kind: "internalTransfer", counterpartyName: "Mercury Credit", createdAt: "2026-03-05T18:00:00Z", postedAt: "2026-03-05T18:00:00Z" }),
      mtx("c1", { accountId: "C1", amount: -120.5, kind: "creditCardTransaction", counterpartyName: "AWS" }),
      mtx("c2", { accountId: "C1", amount: 20, kind: "creditCardCredit", counterpartyName: "AWS" }),
      mtx("c3", { accountId: "C1", amount: 300, kind: "internalTransfer", counterpartyName: "Mercury Checking", createdAt: "2026-03-05T18:00:00Z", postedAt: "2026-03-05T18:00:00Z" }),
    ];
    const m = mercury({ balance: -300, txns, credit: { balance: 199.5 } });
    const r = await runSync(env, { mercury: m, ai: fakeAi({ classifier: async (items) => ({ model: "m", results: items.map((i) => ({ id: i.id, category_code: "6200", confidence: 0.99, reason: "r" })) }) }) });
    expect(r.sync.stats).toMatchObject({ accounts: 2, inserted: 4 });
    expect(await one("SELECT kind, subtype, name, opening_date FROM money_accounts WHERE id = 'mercury_C1'")).toEqual({ kind: "bank", subtype: "credit", name: "Mercury 信用卡", opening_date: "2025-07-01" });
    expect(await count("transactions WHERE account_id = 'mercury_C1'")).toBe(3);
    expect(await count("transactions WHERE category_code = '8000' AND linked_txn_id IS NOT NULL")).toBe(2);
    const bal = r.balances.stats!.find((b) => b.account_id === "mercury_C1")!;
    expect(bal).toMatchObject({ book_cents: 19950, source_cents: 19950, result: "matched" });
  });

  it("a Mercury listing that fails names the account by its name, never by Mercury's id, in the 警示", async () => {
    const api = { "/accounts": { accounts: [bankAccount] }, "/treasury": { accounts: [subAccount(TSY)] }, [`/account/${BANK}/transactions`]: 500, [`/treasury/${TSY}/transactions`]: { transactions: [], cursor: null } };
    await runSync(env, { mercury: mercuryApi(api), ai: noAi() });
    let message = await syncFailure();
    expect(message).toBe("Mercury 同步執行失敗：讀 Example Checking 的交易時，Mercury API 回應 500");

    // Treasury's listing, once the bank's works
    await runSync(env, { mercury: mercuryApi({ ...api, [`/account/${BANK}/transactions`]: { transactions: [] }, [`/treasury/${TSY}/transactions`]: 503 }), ai: noAi() });
    message = await syncFailure();
    expect(message).toBe("Mercury 同步執行失敗：讀 Mercury Treasury 的交易時，Mercury API 回應 503");
    for (const id of [BANK, TSY]) expect(message).not.toContain(id);
  });

  it("a pending 交易 whose one-by-one read fails is named by its account, payee, amount and date, not Mercury's id", async () => {
    const pending = mtx("txn-6a1b3f90", { accountId: BANK, status: "pending", counterpartyName: "Example Hosting", amount: -12.5 });
    const api: Record<string, unknown> = { "/accounts": { accounts: [bankAccount] }, [`/account/${BANK}/transactions`]: { transactions: [pending] } };
    await syncMercury(db(), mercuryApi(api), "2026-03-20");
    expect(await count("transactions WHERE external_id = 'txn-6a1b3f90' AND status = 'pending'")).toBe(1);

    // The listing no longer shows it, so it is asked for by id, and Mercury fails
    await runSync(env, { mercury: mercuryApi({ ...api, [`/account/${BANK}/transactions`]: { transactions: [] }, "/transaction/txn-6a1b3f90": 500 }), ai: noAi() });
    const message = await syncFailure();
    expect(message).toBe("Mercury 同步執行失敗：讀 Example Checking 的交易時，處理中的一筆（Example Hosting，-$12.50，2026-03-10）讀不到：Mercury API 回應 500");
    expect(message).not.toContain("txn-6a1b3f90");
  });

  it("a positive card purchase stops the sync with a 警示 that names the card, payee, amount and date, not Mercury's ids", async () => {
    const bad = mtx("txn-c0ffee42", { accountId: CARD, kind: "creditCardTransaction", amount: 49, counterpartyName: "Example Software" });
    await runSync(env, { mercury: mercuryApi({ "/accounts": { accounts: [] }, "/credit": { accounts: [subAccount(CARD)] }, "/transactions": { transactions: [bad] } }), ai: noAi() });
    const message = await syncFailure();
    expect(message).toContain("讀 Mercury 信用卡 的交易時，");
    expect(message).toContain("一筆信用卡消費（Example Software，$49.00，2026-03-10）是正數");
    expect(message).toContain("正負號");
    for (const id of [CARD, "txn-c0ffee42"]) expect(message).not.toContain(id);
    expect(await count("transactions WHERE external_id = 'txn-c0ffee42'")).toBe(0);
  });

  it("信用卡消費收到正數：停止同步、記失敗，不寫入", async () => {
    const m = mercury({ balance: 0, txns: [mtx("bad", { accountId: "C1", amount: 49, kind: "creditCardTransaction" })], credit: { balance: 0 } });
    const r = await runSync(env, { mercury: m, ai: fakeAi({ classifier: async () => ({ model: "m", results: [] }) }) });
    expect(r.sync.ok).toBe(false);
    expect(r.sync.error).toContain("正負號");
    expect(await count("transactions WHERE external_id = 'bad'")).toBe(0);
  });

  it("信用卡和 Treasury 也出現在 /accounts 時不會重複建立或重複匯入", async () => {
    const m = mercury({ balance: 0, txns: [mtx("c1", { accountId: "C1", amount: -10, kind: "creditCardTransaction" })], credit: { balance: -10 }, treasury: { balance: 0, txns: [] }, listAllInAccounts: true });
    const s = await syncMercury(db(), m, "2026-03-20");
    expect(s.accounts).toBe(3);
    expect(await env.DB.prepare("SELECT id, subtype FROM money_accounts WHERE source = 'mercury' ORDER BY id").all().then((r) => r.results)).toEqual([
      { id: "mercury_A1", subtype: "deposit" },
      { id: "mercury_C1", subtype: "credit" },
      { id: "mercury_T1", subtype: "treasury" },
    ]);
    expect(await count("transactions WHERE external_id = 'c1'")).toBe(1);
  });

  it("兩張信用卡、兩個 Treasury：名稱加上 ID 的開頭來分辨", async () => {
    const sub = (id: string) => ({ id, status: "active", createdAt: "2025-07-01T12:00:00Z", currentBalance: 0, availableBalance: 0 });
    await syncMercury(db(), memoryMercury({ credit: [sub("C1aaaa"), sub("C2bbbb")], treasury: [sub("T1cccc"), sub("T2dddd")] }), "2026-03-20");
    expect((await env.DB.prepare("SELECT name FROM money_accounts WHERE source = 'mercury' ORDER BY id").all<{ name: string }>()).results.map((r) => r.name)).toEqual([
      "Mercury 信用卡（C1aa）", "Mercury 信用卡（C2bb）", "Mercury Treasury（T1cc）", "Mercury Treasury（T2dd）",
    ]);
  });

  it("Treasury：依類型分類，轉入和支票帳戶那邊配對，金額 0 不寫入，餘額一致", async () => {
    const tt = treasuryLedger([
      ["d1", "depositComplete", 1000],
      ["i1", "interestPosted", 3.21],
      ["f1", "mercuryFeePosted", -0.5],
      ["v1", "valuationChangePosted", 1.1],
      ["z1", "manualAmendmentPosted", 0],
      ["x1", "mutualFundTradePosted", 2],
    ]);
    const checking = mtx("to-treasury", { amount: -1000, kind: "treasuryTransfer", counterpartyName: "Mercury Treasury", createdAt: "2026-03-01T18:00:00Z", postedAt: "2026-03-01T18:00:00Z" });
    const m = mercury({ balance: -1000, txns: [checking], treasury: { balance: 1005.81, txns: tt } });
    const r = await runSync(env, { mercury: m, ai: fakeAi({ classifier: async () => ({ model: "m", results: [] }) }) });
    expect(r.sync.ok).toBe(true);
    const rows = await env.DB.prepare("SELECT external_id, category_code, review_status, txn_date FROM transactions WHERE account_id = 'mercury_T1' ORDER BY external_id").all();
    expect(rows.results).toEqual([
      { external_id: "treasury:d1", category_code: "8000", review_status: "auto", txn_date: "2026-03-01" },
      { external_id: "treasury:f1", category_code: "6910", review_status: "auto", txn_date: "2026-03-03" },
      { external_id: "treasury:i1", category_code: "4900", review_status: "auto", txn_date: "2026-03-02" },
      { external_id: "treasury:v1", category_code: "4970", review_status: "needs_review", txn_date: "2026-03-04" },
      { external_id: "treasury:x1", category_code: "9999", review_status: "needs_review", txn_date: "2026-03-06" },
    ]);
    // x1's type has no 固定對應 and no 規則: it went to the AI (which answered nothing here), and stays 待分類 for the next try
    expect(await one("SELECT classified_by, ai_attempts FROM transactions WHERE external_id = 'treasury:x1'")).toEqual({ classified_by: null, ai_attempts: 1 });
    expect(await count("transactions WHERE classified_by IS NULL AND account_id = 'mercury_T1'")).toBe(1);
    expect(await count("transactions WHERE category_code = '8000' AND linked_txn_id IS NOT NULL")).toBe(2);
    expect(r.balances.stats!.find((b) => b.account_id === "mercury_T1")).toMatchObject({ book_cents: 100581, result: "matched" });
    expect(await count("alerts WHERE kind = 'treasury_amount_check'")).toBe(0);
  });

  it("Treasury 歷史分段匯入，之後每天只看到沒有新資料的那一頁就停", async () => {
    const items: [string, string, number][] = Array.from({ length: 250 }, (_, i) => [`t${String(i).padStart(3, "0")}`, "interestPosted", 1]);
    const state = { balance: 0, txns: [], treasury: { balance: 250, txns: treasuryLedger(items) } };
    const m = mercury(state);
    expect(await syncMercury(db(), m, "2026-03-20")).toMatchObject({ inserted: 100, more: true });
    expect(await position("mercury_T1")).not.toBeNull();
    expect(await syncMercury(db(), m, "2026-03-20")).toMatchObject({ inserted: 100, more: true });
    expect(await syncMercury(db(), m, "2026-03-20")).toMatchObject({ inserted: 50, more: false });
    expect(await position("mercury_T1")).toBeNull();
    expect(await count("transactions WHERE account_id = 'mercury_T1'")).toBe(250);

    // 隔天多了 2 筆：從最新的開始翻，第一頁就有新資料，第二頁全是舊的就停
    state.treasury = { balance: 252, txns: treasuryLedger([...items, ["n1", "interestPosted", 1], ["n2", "interestPosted", 1]]) };
    const m2 = mercury(state);
    expect(await syncMercury(db(), m2, "2026-03-21")).toMatchObject({ inserted: 2, more: false });
    expect(sinces(m2, "T1")).toHaveLength(2);
    expect(await count("transactions WHERE account_id = 'mercury_T1'")).toBe(252);
  });

  it("Treasury 金額和餘額的差對不上時記警示", async () => {
    const tt = treasuryLedger([["a", "depositComplete", 100], ["b", "withdrawalPosted", -40]]);
    tt[0] = { ...tt[0], amount: 40 }; // 正負號相反的情況
    await syncMercury(db(), mercury({ balance: 0, txns: [], treasury: { balance: 60, txns: tt } }), "2026-03-20");
    const alerts = await openAlerts(db(), { kinds: ["treasury_amount_check"] });
    expect(alerts.map((a) => a.ref)).toEqual(["treasury:b"]); // 一筆交易一則警示
    expect(alerts[0].message).toContain("withdrawalPosted 40");
  });

  it("Treasury 舊交易的金額對不上：只讀最新一頁的同步不會解除；重新讀到那一筆、對得上了才解除", async () => {
    const items: [string, string, number][] = Array.from({ length: 150 }, (_, i) => [`t${String(i).padStart(3, "0")}`, "interestPosted", 1]);
    // t010 是舊交易，在第二頁（新的在前，一頁 100 筆）
    const ledger = (more: [string, string, number][], t010ok: boolean) =>
      treasuryLedger([...items, ...more]).map((t) => (t.id === "t010" && !t010ok ? { ...t, amount: -1 } : t));
    const state = { balance: 0, txns: [], treasury: { balance: 150, txns: ledger([], false) } };
    expect(await syncMercury(db(), mercury(state), "2026-03-20")).toMatchObject({ more: true }); // 第一頁
    await syncMercury(db(), mercury(state), "2026-03-20"); // 第二頁：讀到 t010
    expect((await openAlerts(db(), { kinds: ["treasury_amount_check"] })).map((a) => a.ref)).toEqual(["treasury:t010"]);

    // 平常的同步：最新一頁沒有新資料就停，沒有再讀到 t010
    const daily = mercury(state);
    await syncMercury(db(), daily, "2026-03-21");
    expect(sinces(daily, "T1")).toHaveLength(1);
    expect(await openAlerts(db(), { kinds: ["treasury_amount_check"] })).toHaveLength(1);

    // 有新交易時一路讀到第二頁，t010 這次對得上了
    state.treasury = { balance: 151, txns: ledger([["n1", "interestPosted", 1]], true) };
    await syncMercury(db(), mercury(state), "2026-03-22");
    expect(await openAlerts(db(), { kinds: ["treasury_amount_check"] })).toEqual([]);
  });

  it("銀行交易的時間看不懂：同步不會整個失敗，那筆不寫入、記警示，其他交易照常匯入", async () => {
    const m = mercury({ balance: -49, txns: [mtx("bad", { createdAt: "not a date", postedAt: "not a date" }), mtx("ok")] });
    const r = await runSync(env, { mercury: m, ai: fakeAi({ classifier: async () => ({ model: "m", results: [] }) }) });
    expect(r.sync.ok).toBe(true);
    expect((await env.DB.prepare("SELECT external_id FROM transactions").all()).results).toEqual([{ external_id: "ok" }]);
    expect((await one<{ message: string }>("SELECT message FROM alerts WHERE kind = 'bad_source_date' AND resolved_at IS NULL"))!.message).toContain("not a date");
  });

  it("兩筆不同的交易日期都看不懂：各記一筆警示，用帳戶、對象、金額和收到的日期寫出是哪一筆，不寫 Mercury 的交易 ID", async () => {
    const m = mercury({ balance: -98, txns: [mtx("bad1", { createdAt: "not a date", postedAt: "not a date" }), mtx("bad2", { createdAt: "2026-13-45", postedAt: "2026-13-45", counterpartyName: "Example Vendor", amount: -12.5 })] });
    await syncMercury(db(), m, "2026-03-20");
    const alerts = await openAlerts(db(), { kinds: ["bad_source_date"] });
    // The ref keeps Mercury's id (one 警示 per 交易); the message, which the AI 指令 reads too, does not
    expect(alerts.map((a) => String(a.ref)).sort()).toEqual(["bad1", "bad2"]);
    expect(alerts.find((a) => a.ref === "bad1")!.message).toBe("Mercury 交易的日期「not a date」看不懂，沒有寫入：Mercury Checking，GitHub，-$49.00。需要調整同步程式。");
    expect(alerts.find((a) => a.ref === "bad2")!.message).toBe("Mercury 交易的日期「2026-13-45」看不懂，沒有寫入：Mercury Checking，Example Vendor，-$12.50。需要調整同步程式。");
  });

  it("Treasury 看不懂的日期不寫入、記警示，其他交易照常匯入", async () => {
    const base = { type: "interestPosted", accountId: "T1", description: "interest", balance: 0 };
    const tt: TreasuryTxn[] = [
      { ...base, id: "bad", amount: 2, balance: 3, canonicalDay: "not a date" },
      { ...base, id: "ok", amount: 1, balance: 1, canonicalDay: "2026-03-05T00:00:00Z" },
    ];
    const m = mercury({ balance: 0, txns: [], treasury: { balance: 3, txns: tt } });
    const r = await runSync(env, { mercury: m, ai: fakeAi({ classifier: async () => ({ model: "m", results: [] }) }) });
    expect(r.sync.ok).toBe(true);
    const rows = await env.DB.prepare("SELECT external_id, txn_date FROM transactions WHERE account_id = 'mercury_T1'").all();
    expect(rows.results).toEqual([{ external_id: "treasury:ok", txn_date: "2026-03-05" }]);
    const alert = await one<{ message: string }>("SELECT message FROM alerts WHERE kind = 'bad_source_date' AND resolved_at IS NULL");
    expect(alert!.message).toBe("Mercury 交易的日期「not a date」看不懂，沒有寫入：Mercury Treasury，$2.00。需要調整同步程式。");
  });
});
