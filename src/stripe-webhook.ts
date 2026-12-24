// The Stripe webhook (ADR 0011): a payment shows up within seconds instead of at the next daily sync. Optional,
// per Stripe account: an account of STRIPE_ACCOUNTS with a webhookSecret takes events at /webhooks/stripe/<acct_…>.
//
// Like the Mercury webhook (src/webhook.ts) it skips Cloudflare Access and checks a signature instead: Stripe-Signature
// is t=<unix seconds>,v1=<hex HMAC-SHA256(webhookSecret, "<t>.<raw body>")> (https://docs.stripe.com/webhooks#verify-manually),
// within the same 300 seconds. An event id is processed once (webhook_events, source 'stripe'). Requests that are not
// processed are noted on the 紀錄 page under the same daily caps as Mercury's.
//
// Nothing in the posted body is written: only its event id is read from it. The event is read again from Stripe's API
// with that account's key, and each balance transaction it names is read by id and recorded through the sync's own path
// (src/sync/stripe.ts, then src/ledger/write.ts). A failure answers 500 so Stripe retries; the daily sync stays the
// backstop. The signature, replay, the record and the caps are the delivery's (src/webhook-delivery.ts); this file is
// Stripe's part: which account's secret signed it, the event id, and the ingest.
import type { Env } from "./env";
import { ingestStripeEvent, stripeLedgerId } from "./sync/stripe";
import { isLiveKey, stripeAccounts, type StripeAccountConfig, type StripeConnect } from "./sync/stripe-source";
import { receive, type WebhookResult } from "./webhook-delivery";

/** Handles one delivery to /webhooks/stripe/:account. `connect` reads Stripe (its API in production). */
export async function handleStripeWebhook(env: Env, account: string, body: string, signature: string | null, connect: StripeConnect, nowSec?: number): Promise<WebhookResult> {
  const db = env.DB;
  return receive<StripeAccountConfig, { id: string }>(db, {
    source: "stripe",
    // No account with a webhook secret (or STRIPE_ACCOUNTS unset or unreadable): nothing is checked, read or written
    secrets: stripeAccounts(env.STRIPE_ACCOUNTS).accounts.filter((a) => a.webhookSecret).map((a) => ({ secret: a.webhookSecret!, key: a })),
    noSecret: "Stripe webhook 還沒設定密鑰，事件沒有處理",
    // Signed: the path must name a Stripe account the ledger has (the daily sync creates it). Checked after the
    // signature, so an unsigned request cannot learn which accounts exist.
    admit: async () => {
      const known = /^acct_\w+$/.test(account) && (await db.prepare("SELECT 1 FROM money_accounts WHERE source = 'stripe' AND external_id = ?").bind(account).first());
      return known ? null : { status: 404, message: "不認得的 Stripe 帳戶" };
    },
    // Only the event id is read from the body
    event: (b) => {
      let id: unknown;
      try {
        id = (JSON.parse(b) as { id?: unknown } | null)?.id;
      } catch {
        return null;
      }
      return typeof id === "string" && /^evt_\w+$/.test(id) ? { id } : null;
    },
    ingest: async (config, ev) => {
      const source = connect(config);
      // The secret that signed it must be the secret of the account the path names
      if ((await source.account()).id !== account) return { refused: { status: 401, message: "簽章不是這個 Stripe 帳戶的" } };
      const r = await ingestStripeEvent(db, source, stripeLedgerId(account), isLiveKey(config.key), ev.id);
      return { type: r.type ?? "unknown", txnIds: r.balanceTxns, outcome: r.outcome };
    },
    // The account's name only: never its key
    failure: (config) => `Stripe webhook for "${config.name}"`,
  }, body, signature, nowSec);
}
