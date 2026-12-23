// Mercury webhook：交易一建立或更新就寫入帳上，不用等每日同步。
// 簽章規則以 https://docs.mercury.com/reference/webhooks 為準：
//   Mercury-Signature: t=<Unix 秒>,v1=<hex HMAC-SHA256(secret, "<t>.<原始 body>")>
// 處理成功才回 200 並記下事件 ID；失敗回 500 讓 Mercury 重試（最多約一天）。每日同步仍照跑，當作最後的保底。
// The signature, replay, the record and the caps are the delivery's (src/webhook-delivery.ts); this file is Mercury's
// part: its secret, its event, and reading the 交易 again from Mercury.
import type { Env } from "./env";
import { ingestMercuryTxnById } from "./sync/mercury";
import type { MercurySource } from "./sync/mercury-source";
import { noteUnprocessed, receive, type WebhookResult } from "./webhook-delivery";

interface MercuryEvent {
  id: string;
  resourceType: string;
  resourceId?: unknown;
  operationType?: string;
}

/** Handles one delivery. A 交易 event is read again from `mercury` (the site's Mercury: its API in production). */
export async function handleMercuryWebhook(env: Env, body: string, signature: string | null, mercury: MercurySource, nowSec?: number): Promise<WebhookResult> {
  // Mercury 的「Verify endpoint」送的是空內容、沒有簽章的 POST，只要求回 200。空內容什麼都不會做，直接回 200。
  if (!body.trim()) return noteUnprocessed(env.DB, "verify", { status: 200, message: "驗證請求" }, "mercury");
  const secret = env.MERCURY_WEBHOOK_SECRET;
  return receive<null, MercuryEvent>(env.DB, {
    source: "mercury",
    // 還沒設密鑰：回 200 但什麼都不做。Mercury 建立 webhook 時會先送驗證請求、要求 200，
    // 而密鑰要建立成功後才拿得到。這段期間的事件不會寫入，每日同步會補上。
    secrets: secret ? [{ secret, key: null }] : [],
    noSecret: "webhook 還沒設定密鑰，事件沒有處理",
    // 簽章對、但不是交易事件（例如 Mercury 的驗證或測試請求）：回 200，不記錄
    event: (b) => {
      try {
        const ev = JSON.parse(b) as MercuryEvent | null;
        return typeof ev?.id === "string" && typeof ev.resourceType === "string" ? ev : null;
      } catch {
        return null;
      }
    },
    ingest: async (_key, ev) => ({
      type: `${ev.resourceType}.${ev.operationType ?? ""}`,
      txnIds: typeof ev.resourceId === "string" ? [ev.resourceId] : [],
      // 餘額事件等：餘額每天同步時更新
      outcome: ev.resourceType === "transaction" && typeof ev.resourceId === "string" ? await ingestMercuryTxnById(env.DB, mercury, ev.resourceId) : "ignored",
    }),
    failure: (_key, ev) => `webhook ${ev.id}`,
  }, body, signature, nowSec);
}
