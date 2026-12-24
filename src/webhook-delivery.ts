// One webhook delivery, whichever sender: Mercury (src/webhook.ts) and Stripe (src/stripe-webhook.ts) each
// supply their secrets, how to read the event id from a verified body, and their ingest; this module does the rest, the
// same for both:
// - nothing is read or ingested while no secret is set (answered 200, so a sender's endpoint check passes; noted);
// - the signature, the scheme both share: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>, within
//   MAX_SKEW_SECONDS, any one of several v1 (sent while a secret is rolled), compared in constant time; a bad one is
//   refused (401, noted) before the body is read;
// - an event id is processed once (webhook_events): a replay is answered and not ingested again;
// - a failing ingest answers 500 and records nothing, so the sender retries; the daily sync stays the backstop;
// - the record: the event, its outcome and the sender's ids of the 交易 it is about, which the 紀錄 page links by
//   (eventTxns);
// - requests not processed (verify, no secret, refused) are noted for the 紀錄 page, at most MAX_UNPROCESSED_PER_DAY of
//   each kind a day for both senders together: these routes skip sign-in, and must not let anyone fill the database;
// - the log line of a failed ingest says which event failed and where in the code, never what it was about.
import type { Label } from "./i18n";
import type { Txn } from "./ledger/write";
import { sourceTxnsByExternalId } from "./ledger/write";
import { forLog } from "./lib/errors";
import { nowIso, ulid } from "./lib/util";
import { inOwnersLang } from "./settings";

/** A signature this many seconds away from now is refused, so that an old delivery cannot be sent again */
export const MAX_SKEW_SECONDS = 300;

const enc = new TextEncoder();

async function hmacHex(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** A signature header for `body` at time `t` (tests sign what they deliver) */
export async function signWebhook(secret: string, body: string, t: number): Promise<string> {
  return `t=${t},v1=${await hmacHex(secret, `${t}.${body}`)}`;
}

/**
 * Checks a `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>` header, the scheme Mercury and Stripe share:
 * within MAX_SKEW_SECONDS of now, and any one of several v1 (sent while a secret is rolled) matching, compared in constant
 * time. Other parts (Stripe's v0) are ignored.
 */
export async function verifySignature(secret: string, header: string | null | undefined, body: string, nowSec = Math.floor(Date.now() / 1000)): Promise<boolean> {
  if (!header) return false;
  const parts = new Map<string, string[]>();
  for (const p of header.split(",")) {
    const i = p.indexOf("=");
    if (i < 0) continue;
    const k = p.slice(0, i).trim();
    parts.set(k, [...(parts.get(k) ?? []), p.slice(i + 1).trim()]);
  }
  const t = Number(parts.get("t")?.[0]);
  if (!Number.isInteger(t) || Math.abs(nowSec - t) > MAX_SKEW_SECONDS) return false;
  const expected = await hmacHex(secret, `${t}.${body}`);
  // While a secret is being changed there can be several v1: any one of them will do
  return (parts.get("v1") ?? []).some((v) => timingSafeEqualHex(v.toLowerCase(), expected));
}

/** What a delivery is answered with. Its message is for the 紀錄 page too, which reads it in the language of the day */
export type WebhookResult = { status: 200 | 400 | 401 | 404 | 500; message: Label | WebhookOutcome };
export type WebhookSource = "mercury" | "stripe";

/**
 * How many requests of one kind that was not processed (verify, no secret, refused) are noted a day: they need no
 * sign-in, so they must not let anyone fill the database.
 */
export const MAX_UNPROCESSED_PER_DAY = 50;
const UNPROCESSED = ["verify", "no_secret", "rejected"] as const;
type Unprocessed = (typeof UNPROCESSED)[number];

/**
 * Notes a request that was not processed, for the 紀錄 page; past the day's cap of its kind (Mercury's and Stripe's
 * together) it is answered and not noted. Each kind has a cap of its own: an empty POST needs no signature, and a day's
 * worth of them must not hide a refused request that comes after.
 */
export async function noteUnprocessed(db: D1Database, kind: Unprocessed, r: WebhookResult, source: WebhookSource): Promise<WebhookResult> {
  const since = new Date(Date.now() - 86400_000).toISOString();
  const n = await db.prepare("SELECT COUNT(*) AS n FROM webhook_events WHERE received_at >= ? AND event_type = ?").bind(since, kind).first<{ n: number }>();
  if ((n?.n ?? 0) < MAX_UNPROCESSED_PER_DAY) {
    await db
      .prepare("INSERT INTO webhook_events (id, event_type, resource_id, outcome, received_at, source) VALUES (?, ?, NULL, ?, ?, ?)")
      .bind(`local:${ulid()}`, kind, `${r.status} ${r.message}`, nowIso(), source)
      .run();
  }
  return r;
}

/**
 * What became of an event's 交易: written (ingested), as it was already (unchanged), kept out by a closed month
 * (blocked), or not looked at: the event is not about a 交易 (ignored), the sender has none by that id (not_found), its
 * account is not in the ledger (unknown_account) or not the one it was recorded on (other_account), its date does not
 * read (bad_date).
 */
export type WebhookOutcome = "ingested" | "unchanged" | "blocked" | "ignored" | "not_found" | "unknown_account" | "other_account" | "bad_date";

/** What an ingest did with an event, as it is recorded */
export interface Ingested {
  /** The event's type, as the sender names it */
  type: string;
  /** The sender's ids of the 交易 the event is about (Mercury's transaction id, Stripe's balance transaction ids) */
  txnIds: string[];
  outcome: WebhookOutcome;
}

/** One sender's part of a delivery: `K` is what a secret is the secret of, `E` the sender's event. */
export interface Sender<K, E extends { id: string }> {
  source: WebhookSource;
  /** Each secret that may have signed a delivery, with what it is the secret of; none: no secret is set */
  secrets: { secret: string; key: K }[];
  /** The answer while no secret is set */
  noSecret: Label;
  /** After the signature, before the body is read: a refusal (noted), or null to go on */
  admit?: (key: K) => Promise<WebhookResult | null>;
  /** The event a verified body is about; null when it is not one (answered, not recorded) */
  event: (body: string) => E | null;
  /** Records what the event is about. `refused`: answered and noted, the event not recorded. Throwing answers 500. */
  ingest: (key: K, ev: E) => Promise<Ingested | { refused: WebhookResult }>;
  /** What failed when the ingest throws, for the log line: names, never a secret or a key */
  failure: (key: K, ev: E) => string;
}

/** Receives one delivery from `s` (see the top of this file). */
export async function receive<K, E extends { id: string }>(db: D1Database, s: Sender<K, E>, body: string, signature: string | null, nowSec?: number): Promise<WebhookResult> {
  const note = (kind: "no_secret" | "rejected", r: WebhookResult) => noteUnprocessed(db, kind, r, s.source);
  if (!s.secrets.length) return note("no_secret", { status: 200, message: s.noSecret });
  let signer: { key: K } | null = null;
  for (const c of s.secrets) {
    if (await verifySignature(c.secret, signature, body, nowSec)) {
      signer = c;
      break;
    }
  }
  if (!signer) return note("rejected", { status: 401, message: "簽章不對" });
  const { key } = signer;
  const refused = await s.admit?.(key);
  if (refused) return note("rejected", refused);

  const ev = s.event(body);
  if (!ev) return { status: 200, message: "不是事件，略過" };
  if (await db.prepare("SELECT 1 FROM webhook_events WHERE id = ?").bind(ev.id).first()) return { status: 200, message: "重複的事件，已處理過" };

  let r: Ingested | { refused: WebhookResult };
  try {
    r = await inOwnersLang(db, () => s.ingest(key, ev));
  } catch (e) {
    console.error(`${s.failure(key, ev)} failed: ${forLog(e)}`);
    return { status: 500, message: "處理失敗，請重送" };
  }
  if ("refused" in r) return note("rejected", r.refused);
  await db
    .prepare("INSERT INTO webhook_events (id, event_type, resource_id, outcome, received_at, source) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING")
    .bind(ev.id, r.type, r.txnIds.join(",") || null, r.outcome, nowIso(), s.source)
    .run();
  return { status: 200, message: r.outcome };
}

/** The sender's 交易 ids an event row carries (resource_id), each with this ledger's 交易 when there is one */
export type EventTxn = { id: string; txn: string | null };

/** For each event row (its source and resource_id), the 交易 it is about: the sender's id, and this ledger's 交易 for it. */
export async function eventTxns(db: D1Database, rows: { source: string | null; resourceId: string | null }[]): Promise<EventTxn[][]> {
  const sourceOf = (s: string | null): WebhookSource => (s === "stripe" ? "stripe" : "mercury");
  const idsOf = (c: string | null) => (c ? c.split(",").filter(Boolean) : []);
  const found = new Map<WebhookSource, Map<string, Txn>>();
  for (const source of ["mercury", "stripe"] as const) {
    const ids = [...new Set(rows.filter((r) => sourceOf(r.source) === source).flatMap((r) => idsOf(r.resourceId)))];
    found.set(source, await sourceTxnsByExternalId(db, source, ids));
  }
  return rows.map((r) => idsOf(r.resourceId).map((id) => ({ id, txn: found.get(sourceOf(r.source))!.get(id)?.id ?? null })));
}

/** 真正的事件（不含驗證和被拒絕的請求） */
const REAL_EVENT_SQL = `event_type NOT IN (${UNPROCESSED.map((k) => `'${k}'`).join(",")})`;

/** 事件紀錄只留 30 天（Mercury 最多重試約一天，留久一點只是方便查）。 */
export async function pruneWebhookEvents(db: D1Database, now = Date.now()) {
  const cutoff = new Date(now - 30 * 86400_000).toISOString();
  const r = await db.prepare("DELETE FROM webhook_events WHERE received_at < ?").bind(cutoff).run();
  return { deleted: r.meta.changes ?? 0 };
}

/** 最近幾天收到的真正事件（不含驗證和被拒絕的請求）：幾個、最後一個的時間。總覽的「即時同步」用。 */
export async function recentWebhookActivity(db: D1Database, now = Date.now(), days = 7): Promise<{ events: number; lastAt: string | null }> {
  const r = await db
    .prepare(`SELECT MAX(received_at) AS at, COUNT(*) AS n FROM webhook_events WHERE received_at >= ? AND ${REAL_EVENT_SQL}`)
    .bind(new Date(now - days * 86400_000).toISOString())
    .first<{ at: string | null; n: number }>();
  return { events: r?.n ?? 0, lastAt: r?.at ?? null };
}
