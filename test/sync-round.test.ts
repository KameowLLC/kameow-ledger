import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { AiClassifier } from "../src/classify/engine";
import { say } from "../src/i18n";
import { loadStatus, syncSummary } from "../src/status";
import { runSyncRound, syncProgress, type SyncRequest } from "../src/sync-workflow";
import { MAX_WRITES_PER_RUN, syncRound, type RoundSource } from "../src/sync/round";
import { memoryMercury } from "../src/sync/mercury-source";
import { httpStripe } from "../src/sync/stripe-source";
import { envWith, oneStripe } from "./env";
import { db, fakeAi, freshDb, jobRun, one, syncRequest } from "./helpers";

beforeEach(freshDb);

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
    expect(r).toMatchObject({ inserted: 2, accounts: 1 });
    expect(say(r.error!)).toBe("Stripe 同步失敗：讀 Stripe 帳戶「Example Stripe」時，HTTP 401");
    expect(r.runs.stripe_sync).toMatchObject({ ok: false });
    expect(r.runs.mercury_sync).toMatchObject({ ok: true });
  });

  it("a Stripe failure shows in 立刻同步's progress", async () => {
    await syncRequest("q", new Date().toISOString());
    const broken = (a: { key: string }) => httpStripe(a.key, (async () => new Response("{}", { status: 401 })) as typeof fetch);
    await runSyncRound(envWith(oneStripe), { id: "q", attempt: "q" }, { stripe: broken, mercury: memoryMercury(), ai: fakeAi({ classifier: async () => ({ model: "m", results: [] }) }) });
    const row = (await one<SyncRequest>("SELECT * FROM sync_requests WHERE id = 'q'"))!;
    expect(syncProgress(row, Date.now()).sync).toMatchObject({ error: "Stripe 同步失敗：讀 Stripe 帳戶「Example Stripe」時，Stripe API 回應 401" });
  });

  it("an AI that failed shows in 立刻同步's progress, which then does not say that all is done", async () => {
    await syncRequest("q", new Date().toISOString());
    const at = "2026-03-10T18:00:00Z";
    const mercury = memoryMercury({
      accounts: [{ id: "A1", name: "Example Checking", status: "active", type: "mercury", kind: "checking", createdAt: "2026-01-01T12:00:00Z", currentBalance: -49, availableBalance: -49 }],
      txns: [{ id: "t1", accountId: "A1", amount: -49, status: "sent", kind: "debitCardTransaction", createdAt: at, postedAt: at, counterpartyName: "Example Vendor" }],
    });
    const round = (classifier: AiClassifier) => runSyncRound(env, { id: "q", attempt: "q" }, { mercury, ai: fakeAi({ classifier }) });
    const progress = async () => syncProgress((await one<SyncRequest>("SELECT * FROM sync_requests WHERE id = 'q'"))!, Date.now());
    await round(async () => { throw new Error("HTTP 529"); });
    expect(await progress()).toMatchObject({ ai: { error: "AI 分類失敗：HTTP 529" }, finished: "跑了 1 輪，還有沒完成的部分，下次同步會再試。" });
    // An answer that cannot be used is no failure, but the 交易 is not filed either
    const again = () => db().prepare("UPDATE sync_requests SET status = 'running', finished_at = NULL, round = 0").run();
    await again();
    await round(async () => ({ model: "m", results: [] }));
    expect(await progress()).toMatchObject({ ai: { done: 0, total: 1 }, finished: "跑了 1 輪，還有沒完成的部分，下次同步會再試。" });
    // Asked for the third time, it is not asked again: that is for the owner, not for the next sync
    for (let i = 0; i < 2; i++) {
      await again();
      await round(async () => ({ model: "m", results: [] }));
      expect((await progress()).finished).toBe("有 1 筆 AI 試了 3 次都沒有答案，請到待確認自己選分類，或再請 AI 分類一次。");
    }
    // Nor is there anything for the next sync when the third time it did not answer at all
    await db().prepare("UPDATE transactions SET ai_attempts = 2").run();
    await again();
    await round(async () => { throw new Error("HTTP 529"); });
    expect(await progress()).toMatchObject({ ai: { error: "AI 分類失敗：HTTP 529" }, finished: "有 1 筆 AI 試了 3 次都沒有答案，請到待確認自己選分類，或再請 AI 分類一次。" });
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
    expect(syncSummary((await loadStatus(envWith(oneStripe), "2026-03-17")).lastSync)).toBe("2026-03-10（失敗：Stripe 同步：HTTP 401）");
    expect(syncSummary((await loadStatus(env, "2026-03-17")).lastSync)).toBe("2026-03-10（成功）");
  });
});
