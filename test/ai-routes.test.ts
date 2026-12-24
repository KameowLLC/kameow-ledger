import { beforeEach, describe, expect, it } from "vitest";
import type { AiClassifier } from "../src/classify/engine";
import { getTxn, upsertSourceTxn } from "../src/ledger/write";
import { syncProgress, type SyncRequest } from "../src/sync-workflow";
import { categorise, db, freshDb, post, src, withAi } from "./helpers";

beforeEach(freshDb);

const answer = (code: string, confidence: number): AiClassifier => async (items) => ({ model: "fake", results: items.map((i) => ({ id: i.id, category_code: code, confidence, reason: "假的" })) });
const send = (ai: Parameters<typeof withAi>[0], path: string, body: Record<string, string>, htmx = true) =>
  post(path, body, { ai, headers: htmx ? { "HX-Request": "true" } : {} });

describe("請 AI 重新分類（路由）", () => {
  it("從交易明細頁：轉址回明細", async () => {
    const a = await upsertSourceTxn(db(), src());
    const res = await send({ classifier: answer("6200", 0.5) }, `/transactions/${a.id}/reclassify`, { from: "detail" }, false);
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe(`/transactions/${a.id}`);
    expect((await getTxn(db(), a.id))!.category_code).toBe("6200");
  });

  it("從待確認頁、還要確認：換成新的卡片", async () => {
    const a = await upsertSourceTxn(db(), src());
    const html = await (await send({ classifier: answer("6200", 0.5) }, `/transactions/${a.id}/reclassify`, { hint: "x" })).text();
    expect(html).toContain(`id="r-${a.id}"`);
    expect(html).toContain("AI：假的");
    expect(html).not.toContain("已自動通過");
  });

  it("from 待確認, when the AI is sure and the owner confirmed its 分類 for the payee twice, then the 交易 still waits: a new card, the 規則 box pre-checked", async () => {
    for (let i = 0; i < 2; i++) {
      const t = await upsertSourceTxn(db(), src());
      await categorise(t.id, "6200");
    }
    const a = await upsertSourceTxn(db(), src());
    const html = await (await send({ classifier: answer("6200", 0.99) }, `/transactions/${a.id}/reclassify`, {})).text();
    expect(html).toContain(`id="r-${a.id}"`);
    expect(html).not.toContain("已自動通過");
    expect(html).not.toContain("AI 沒把握");
    expect(html).toMatch(/name="make_rule" value="1" checked/);
    expect(await getTxn(db(), a.id)).toMatchObject({ category_code: "6200", review_status: "needs_review" });
  });

  it("from 待確認, when the AI's new answer is below the 信心度門檻, then the new card is marked 「AI 沒把握」", async () => {
    const a = await upsertSourceTxn(db(), src());
    const html = await (await send({ classifier: answer("6200", 0.5) }, `/transactions/${a.id}/reclassify`, {})).text();
    expect(html).toContain(`id="r-${a.id}"`);
    expect(html).toContain("AI 沒把握");
    expect(html).not.toMatch(/name="make_rule" value="1" checked/);
  });
});

describe("同步進度", () => {
  const NOW = Date.parse("2026-03-20T15:05:00Z");
  const base: SyncRequest = { id: "q", started_at: "2026-03-20T15:00:00.000Z", finished_at: null, status: "running", attempt: "q", alive_at: "2026-03-20T15:00:00.000Z", round: 0, inserted: 0, updated: 0, classified: 0, paired: 0, accounts: 0, pending_accounts: 0, ai_remaining: 0, sync_error: null, ai_error: null, error: null };
  it("還沒跑完第一輪：沒有進度條", () => {
    expect(syncProgress(base, NOW)).toMatchObject({ running: true, sync: null, ai: null, failed: null, finished: null });
  });
  it("跑到一半", () => {
    const p = syncProgress({ ...base, round: 2, accounts: 3, pending_accounts: 1, inserted: 40, updated: 2, classified: 20, ai_remaining: 15 }, NOW);
    expect(p.sync).toEqual({ done: 2, total: 3, text: "匯入中，2 / 3 個帳戶完成・新增 40 筆、更新 2 筆" });
    expect(p.ai).toEqual({ done: 20, total: 35, text: "20 / 35 筆" });
  });
  it("錯誤、完成、失敗", () => {
    expect(syncProgress({ ...base, round: 1, sync_error: "Mercury 同步失敗：HTTP 401", ai_error: "沒有設定 ANTHROPIC_API_KEY" }, NOW)).toMatchObject({ sync: { error: "Mercury 同步失敗：HTTP 401" }, ai: { error: "AI 分類失敗：沒有設定 ANTHROPIC_API_KEY" } });
    expect(syncProgress({ ...base, status: "done", round: 3, accounts: 2, paired: 2 }, NOW)).toMatchObject({ running: false, finished: "配對轉帳 2 對。全部完成（3 輪）。", ai: { text: "沒有要分類的交易" } });
    // What else there is to say follows what is left, and stands in place of 全部完成
    const more = { ...base, status: "done", round: 40, error: "Example note" } as const;
    expect(syncProgress(more, NOW).finished).toBe("Example note。");
    expect(syncProgress({ ...more, ai_remaining: 3 }, NOW).finished).toBe("跑了 40 輪，還有沒完成的部分，下次同步會再試。Example note。");
    expect(syncProgress({ ...base, status: "failed", error: "背景同步中斷" }, NOW).failed).toBe("背景同步中斷");
  });
});
