import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { loadStatus, syncSummary } from "../src/status";
import { runSyncRound, syncProgress, type SyncRequest } from "../src/sync-workflow";
import { MAX_WRITES_PER_RUN, syncRound, type RoundSource } from "../src/sync/round";
import { memoryMercury } from "../src/sync/mercury-source";
import { httpStripe } from "../src/sync/stripe-source";
import { db, fakeAi, freshDb, jobRun, one, syncRequest } from "./helpers";

beforeEach(freshDb);

// Made-up accounts and test-mode keys only (hard rule 10)
const CONFIG = JSON.stringify([{ name: "Example Stripe", key: "rk_test_round" }]);
const stats = (inserted: number, updated: number, more = false) => ({ accounts: 1, seen: inserted + updated, inserted, updated, blocked: 0, more, pending_accounts: more ? 1 : 0 });

describe("one sync round, one result for every source", () => {
  it("the sources share one write budget, in order, and the round sums their figures", async () => {
    const budgets: number[] = [];
    const sources: RoundSource[] = [
      { job: "stripe_sync", run: async (budget) => (budgets.push(budget), stats(30, 5)) },
      { job: "mercury_sync", run: async (budget) => (budgets.push(budget), { ...stats(10, 0, true), voided_missing: 0 }) },
    ];
    const r = await syncRound(db(), sources);
    expect(budgets).toEqual([MAX_WRITES_PER_RUN, MAX_WRITES_PER_RUN - 35]);
    expect(r).toMatchObject({ inserted: 40, updated: 5, accounts: 2, pending_accounts: 1, more: true, error: null });
  });

  it("a source that fails does not stop the next one, and the round names it in its error", async () => {
    const budgets: number[] = [];
    const r = await syncRound(db(), [
      { job: "stripe_sync", run: async () => { throw new Error("讀 Stripe 帳戶「Example Stripe」時，HTTP 401"); } },
      { job: "mercury_sync", run: async (budget) => (budgets.push(budget), { ...stats(2, 0), voided_missing: 0 }) },
    ]);
    expect(budgets).toEqual([MAX_WRITES_PER_RUN]);
    expect(r).toMatchObject({ inserted: 2, accounts: 1, error: "Stripe 同步失敗：讀 Stripe 帳戶「Example Stripe」時，HTTP 401" });
    expect(r.runs.stripe_sync).toMatchObject({ ok: false });
    expect(r.runs.mercury_sync).toMatchObject({ ok: true });
  });

  it("a Stripe failure shows in 立刻同步's progress", async () => {
    await syncRequest("q", new Date().toISOString());
    const broken = (a: { key: string }) => httpStripe(a.key, (async () => new Response("{}", { status: 401 })) as typeof fetch);
    await runSyncRound({ ...env, STRIPE_ACCOUNTS: CONFIG }, { id: "q", attempt: "q" }, { stripe: broken, mercury: memoryMercury(), ai: fakeAi({ classifier: async () => ({ model: "m", results: [] }) }) });
    const row = (await one<SyncRequest>("SELECT * FROM sync_requests WHERE id = 'q'"))!;
    expect(row.sync_error).toContain("Stripe 同步失敗");
    expect(syncProgress(row, Date.now()).sync).toMatchObject({ error: row.sync_error });
  });

  it("one source failing does not hide what the other did: the progress shows its figures and the error", async () => {
    const NOW = Date.parse("2026-03-20T15:05:00Z");
    const base: SyncRequest = { id: "q", started_at: "2026-03-20T15:00:00.000Z", finished_at: null, status: "running", attempt: "q", alive_at: "2026-03-20T15:04:00.000Z", round: 1, inserted: 0, updated: 0, classified: 0, paired: 0, accounts: 0, pending_accounts: 0, ai_remaining: 0, sync_error: null, ai_error: null, error: null };
    const error = "Stripe 同步失敗：讀 Stripe 帳戶「Example Stripe」時，HTTP 401";
    expect(syncProgress({ ...base, accounts: 2, pending_accounts: 1, inserted: 40, sync_error: error }, NOW).sync).toEqual({ done: 1, total: 2, text: "匯入中，1 / 2 個帳戶完成・新增 40 筆、更新 0 筆", error });
    // Nothing read at all: the error alone
    expect(syncProgress({ ...base, sync_error: error }, NOW).sync).toEqual({ error });
  });

  it("上次同步 reads every source of a round: a failed Stripe sync shows while Stripe is configured", async () => {
    await jobRun({ id: "s1", job: "stripe_sync", status: "failed", started: "2026-03-10T12:00:00Z", finished: "2026-03-10T12:00:30Z", error: "HTTP 401" });
    await jobRun({ id: "m1", job: "mercury_sync", status: "ok", started: "2026-03-10T12:01:00Z", finished: "2026-03-10T12:02:00Z" });
    expect(syncSummary((await loadStatus({ ...env, STRIPE_ACCOUNTS: CONFIG }, "2026-03-17")).lastSync)).toBe("2026-03-10（失敗：Stripe 同步：HTTP 401）");
    expect(syncSummary((await loadStatus(env, "2026-03-17")).lastSync)).toBe("2026-03-10（成功）");
  });
});
