// The Mercury webhook: a 交易 is on the ledger as soon as it is made or changed, without waiting for the daily sync.
// Signed as https://docs.mercury.com/reference/webhooks says:
//   Mercury-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
// Answered 200, with the event's id recorded, only once it is dealt with; a failure answers 500 and Mercury tries again
// (for about a day). The daily sync still runs, as the backstop.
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
  // Mercury's 'Verify endpoint' sends an empty POST without a signature and only wants a 200: nothing is done with it
  if (!body.trim()) return noteUnprocessed(env.DB, "verify", { status: 200, message: "驗證請求" }, "mercury");
  const secret = env.MERCURY_WEBHOOK_SECRET;
  return receive<null, MercuryEvent>(env.DB, {
    source: "mercury",
    // No secret yet: answered 200 and nothing is done. Mercury sends a check that wants a 200 while a webhook is being
    // made, and gives the secret only once it is. What happens meanwhile is not recorded; the daily sync brings it.
    secrets: secret ? [{ secret, key: null }] : [],
    noSecret: "webhook 還沒設定密鑰，事件沒有處理",
    // Signed, but about no 交易 (a check or a test of Mercury's): answered 200, not recorded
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
      // About a balance, say: those are brought up to date by the daily sync
      outcome: ev.resourceType === "transaction" && typeof ev.resourceId === "string" ? await ingestMercuryTxnById(env.DB, mercury, ev.resourceId) : "ignored",
    }),
    failure: (_key, ev) => `webhook ${ev.id}`,
  }, body, signature, nowSec);
}
