// Stripe as the ledger reads it, one Stripe account per key: the account, its balance, its balance transactions page by
// page, the products of a payment and a payout's arrival day. Everything Stripe-specific about reading it stays in this
// file: the configuration (STRIPE_ACCOUNTS), the API paths and paging, Stripe's unix times, how its balance is split by
// currency, where a payment's products are found, and how a balance transaction becomes one or two 交易 (gross and
// fee). The sync (src/sync/stripe.ts) decides what the ledger does with what it reads.
//
// Two adapters satisfy StripeSource: httpStripe (Stripe's API, in production) and memoryStripe (Stripe's records held in
// memory, for tests). Both turn Stripe's records into the ledger's terms with the same code. No test calls Stripe.
//
// A key never leaves this file's callers: it is not written to D1, logs, 警示 or errors (ADR 0011 §3).

import { msg, type Label, type Message } from "../i18n";
import type { SourceTxn } from "../ledger/write";
import { Failure } from "../lib/errors";
import { bizDate } from "../lib/util";
import { STRIPE_DESCRIPTION } from "./stripe-facts";

export const STRIPE_API = "https://api.stripe.com/v1";

// ---- Configuration ----

/** One Stripe account as STRIPE_ACCOUNTS lists it */
export interface StripeAccountConfig {
  /** What the ledger calls the account */
  name: string;
  /** A restricted, read-only key (rk_live_… or rk_test_…) */
  key: string;
  /** The signing secret of its webhook endpoint, when one is set up */
  webhookSecret?: string;
}

/**
 * Reads STRIPE_ACCOUNTS: a JSON list of { name, key, webhookSecret? }. Not set (or blank): no account and no problem. A
 * value that does not read gives no account at all and a problem that says what is wrong and where, never a value from
 * it (it holds keys).
 */
export function stripeAccounts(raw: string | undefined): { accounts: StripeAccountConfig[]; problem: Message | null } {
  if (!raw?.trim()) return { accounts: [], problem: null };
  const bad = (problem: Message) => ({ accounts: [], problem: msg("STRIPE_ACCOUNTS 設定有誤：{problem}。在修正之前，Stripe 帳戶都不會同步。", { problem }) });
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    return bad(msg("不是 JSON"));
  }
  if (!Array.isArray(list)) return bad(msg("要是一個清單（{shape}）", { shape: '[ { "name": …, "key": … } ]' }));
  const accounts: StripeAccountConfig[] = [];
  for (const [i, item] of list.entries()) {
    const wrong = (what: Label) => bad(msg("第 {n} 個帳戶{what}", { n: i + 1, what: msg(what) }));
    if (!item || typeof item !== "object" || Array.isArray(item)) return bad(msg("第 {n} 個帳戶不是 {shape} 的物件", { n: i + 1, shape: "{ name, key }" }));
    const { name, key, webhookSecret } = item as Record<string, unknown>;
    if (typeof name !== "string" || !name.trim()) return wrong("少了 name");
    if (typeof key !== "string" || !key.trim()) return wrong("少了 key");
    // Only a restricted key: a secret key (sk_) can write, and the ledger only reads
    if (!/^rk_(live|test)_\S+$/.test(key.trim())) return wrong("的 key 不是限制金鑰（要是 rk_ 開頭的唯讀金鑰）");
    if (webhookSecret !== undefined && (typeof webhookSecret !== "string" || !webhookSecret.trim())) return wrong("的 webhookSecret 要是文字");
    accounts.push({ name: name.trim(), key: key.trim(), ...(webhookSecret ? { webhookSecret: (webhookSecret as string).trim() } : {}) });
  }
  return { accounts, problem: null };
}

// ---- Stripe's records, as its API returns them ----

/** GET /v1/account: the fields the ledger reads */
export interface StripeAccountRecord {
  id: string;
  /** Unix time, in seconds */
  created: number;
}

/** One currency's amount in GET /v1/balance, in the currency's smallest unit (cents for USD) */
export interface StripeMoney {
  amount: number;
  currency: string;
}

/** GET /v1/balance: the fields the ledger reads */
export interface StripeBalanceRecord {
  available: StripeMoney[];
  pending: StripeMoney[];
}

/** GET /v1/balance_transactions: one entry, the fields the ledger reads. Amounts are signed; fee is what Stripe kept. */
export interface StripeBalanceTxnRecord {
  id: string;
  object?: string;
  amount: number;
  fee: number;
  net: number;
  currency: string;
  /** Unix times, in seconds */
  created: number;
  available_on: number;
  reporting_category: string;
  type: string;
  /** The object behind it: a charge (ch_…, py_…), refund, dispute, payout (po_…)…; null for some fees */
  source: string | null;
  status?: string;
  /** Free text (it can hold the payer's email): never read */
  description?: string | null;
}

/** A product as a line item names it: its id, or the product itself when expanded */
export type StripeProductRef = string | { id: string; name?: string | null };

/** A Checkout Session's or an invoice's line item */
export interface StripeLineItem {
  description?: string | null;
  price?: { product?: StripeProductRef | null } | null;
  /** Newer API versions name an invoice line's product here */
  pricing?: { price_details?: { product?: string | null } | null } | null;
}

/** GET /v1/charges/:id: the fields the ledger reads (the rest, the payer's details included, is never read) */
export interface StripeChargeRecord {
  id: string;
  payment_intent?: string | null;
  invoice?: string | null;
  [other: string]: unknown;
}

/** GET /v1/checkout/sessions?payment_intent=…: the fields the ledger reads */
export interface StripeCheckoutSessionRecord {
  id: string;
  payment_intent?: string | null;
  payment_link?: string | null;
  total_details?: { amount_tax?: number | null } | null;
  line_items?: { data: StripeLineItem[] } | null;
  [other: string]: unknown;
}

/** GET /v1/invoices/:id: the fields the ledger reads */
export interface StripeInvoiceRecord {
  id: string;
  tax?: number | null;
  total_taxes?: { amount: number }[] | null;
  lines: { data: StripeLineItem[] };
  [other: string]: unknown;
}

/** GET /v1/payouts/:id: the fields the ledger reads */
export interface StripePayoutRecord {
  id: string;
  amount: number;
  /** Unix time, in seconds: when the payout is expected at the bank */
  arrival_date: number;
}

/** GET /v1/events/:id: the fields the ledger reads. Only the ids of balance transactions are taken from its object. */
export interface StripeEventRecord {
  id: string;
  type: string;
  data: { object: Record<string, unknown> };
}

// ---- The interface ----

/** A Stripe account in the ledger's terms */
export interface StripeAccountInfo {
  /** Stripe's id (acct_…) */
  id: string;
  /** When the account was created (an ISO time) */
  createdAt: string;
}

/** The balance the ledger compares with its book: available + pending, in USD (ADR 0011 §6) */
export interface StripeBalance {
  cents: number;
  /** Other currencies with a balance that is not 0 (upper case), which the ledger does not keep */
  otherCurrencies: string[];
}

/** A product of a payment */
export interface StripeProduct {
  /** Stripe's product id (prod_…): what a 「Stripe 商品」 規則 matches, so a renamed product keeps its 規則 */
  id: string;
  name: string;
}

/** What the ledger keeps about a payment beyond its balance transaction */
export interface StripePayment {
  /** From its Checkout Session's line items, else its invoice's lines, else none */
  products: StripeProduct[];
  paymentLink: string | null;
  /** Sales tax in cents; more than 0 keeps the payment for the owner (ADR 0011 §11) */
  amountTax: number;
}

/** Where a listing goes on: after this balance transaction. The caller keeps it between runs (as JSON). */
export interface StripePosition {
  after?: string;
}

export interface StripePage {
  /** Newest first, as Stripe lists them */
  entries: StripeBalanceTxnRecord[];
  /** Where the next page starts; null when this one was the last */
  next: StripePosition | null;
}

/** One Stripe account, read with its key. */
export interface StripeSource {
  account(): Promise<StripeAccountInfo>;
  balance(): Promise<StripeBalance>;
  /** One page of balance transactions, newest first: `{}` for the first page, then each page's `next`. */
  page(at: StripePosition, limit?: number): Promise<StripePage>;
  /** The products, Payment Link and sales tax of the payment behind a balance transaction (its source id). */
  payment(sourceId: string): Promise<StripePayment>;
  /** A payout by id; null when Stripe has none. */
  payout(id: string): Promise<StripePayoutRecord | null>;
  /** An event by id (the webhook reads it again rather than trusting what was posted); null when Stripe has none. */
  event(id: string): Promise<StripeEvent | null>;
  /** A balance transaction by id; null when Stripe has none. */
  balanceTxn(id: string): Promise<StripeBalanceTxnRecord | null>;
}

/** A live-mode key (rk_live_…), as opposed to a test-mode one */
export const isLiveKey = (key: string) => key.startsWith("rk_live_");

/** An event as Stripe's API returns it, in the ledger's terms: the balance transactions its object names. */
export interface StripeEvent {
  id: string;
  type: string;
  /** txn_… ids: a charge's, a refund's or a payout's balance_transaction, a failed payout's failure_balance_transaction, a dispute's balance_transactions */
  balanceTxns: string[];
}

/** Gives the source of a configured account: httpStripe in production, memoryStripes in tests. */
export type StripeConnect = (account: StripeAccountConfig) => StripeSource;

// ---- Stripe's records in the ledger's terms (both adapters) ----

const accountInfo = (a: StripeAccountRecord): StripeAccountInfo => ({ id: a.id, createdAt: new Date(a.created * 1000).toISOString() });

function balanceOf(b: StripeBalanceRecord): StripeBalance {
  const all = [...(b.available ?? []), ...(b.pending ?? [])];
  const cents = all.filter((m) => m.currency.toLowerCase() === "usd").reduce((sum, m) => sum + m.amount, 0);
  const other = all.filter((m) => m.currency.toLowerCase() !== "usd" && m.amount !== 0).map((m) => m.currency.toUpperCase());
  return { cents, otherCurrencies: [...new Set(other)].sort() };
}

function eventOf(e: StripeEventRecord): StripeEvent {
  const o = e.data?.object ?? {};
  const ids = new Set<string>();
  const add = (v: unknown) => {
    const id = typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string" ? (v as { id: string }).id : null;
    if (id && /^txn_\w+$/.test(id)) ids.add(id);
  };
  add(o.balance_transaction);
  add(o.failure_balance_transaction);
  if (Array.isArray(o.balance_transactions)) o.balance_transactions.forEach(add);
  return { id: e.id, type: e.type, balanceTxns: [...ids] };
}

/** Balance transactions per page */
export const STRIPE_PAGE = 100;

function productOf(li: StripeLineItem): StripeProduct | null {
  const p = li.price?.product ?? li.pricing?.price_details?.product ?? null;
  if (!p) return null;
  if (typeof p === "string") return { id: p, name: li.description?.trim() || p };
  return { id: p.id, name: p.name?.trim() || li.description?.trim() || p.id };
}

/** The products of line items, each once, in order */
function productsOf(items: StripeLineItem[]): StripeProduct[] {
  const seen = new Map<string, StripeProduct>();
  for (const li of items) {
    const p = productOf(li);
    if (p && !seen.has(p.id)) seen.set(p.id, p);
  }
  return [...seen.values()];
}

/** A payment's details from its Checkout Session (Payment Links), else its invoice, else none. */
function paymentFrom(session: StripeCheckoutSessionRecord | null, invoice: StripeInvoiceRecord | null): StripePayment {
  if (session) return { products: productsOf(session.line_items?.data ?? []), paymentLink: session.payment_link ?? null, amountTax: session.total_details?.amount_tax ?? 0 };
  if (invoice) {
    const tax = invoice.tax ?? (invoice.total_taxes ?? []).reduce((s, t) => s + t.amount, 0);
    return { products: productsOf(invoice.lines.data), paymentLink: null, amountTax: tax };
  }
  return { products: [], paymentLink: null, amountTax: 0 };
}

/** A balance transaction backed by a payment, whose products are looked up: a charge or a payment (ACH and the like). */
export const isPayment = (b: Pick<StripeBalanceTxnRecord, "type">) => b.type === "charge" || b.type === "payment";
/** A balance transaction recorded as two 交易, its amount and its fee (ADR 0011 §4): a payment or a dispute. */
const isSplit = (b: StripeBalanceTxnRecord) => isPayment(b) || b.reporting_category === "dispute";
/** A balance transaction about a payout, whose arrival day is looked up. */
export const isPayout = (b: Pick<StripeBalanceTxnRecord, "reporting_category">) => b.reporting_category === "payout" || b.reporting_category === "payout_reversal";

/** The external ids the ledger records a balance transaction under: the 交易 of its amount, and of its fee when split. */
export const stripeExternalIds = (b: StripeBalanceTxnRecord): string[] => (isSplit(b) && b.fee !== 0 ? [b.id, `${b.id}:fee`] : [b.id]);

/**
 * A balance transaction as the ledger records it (ADR 0011 §4): a payment or a dispute as its gross amount and, when the
 * fee is not 0, minus its fee (`…:fee`); anything else as one 交易 of its net. Dated by `created`, in Wyoming time.
 * raw_json keeps only the fields ADR 0011 §9 lists: nothing about the customer.
 */
export function stripeSourceTxns(
  b: StripeBalanceTxnRecord,
  more: { payment: StripePayment | null; payout: StripePayoutRecord | null; livemode: boolean },
): Omit<SourceTxn, "account_id">[] {
  const ts = new Date(b.created * 1000).toISOString();
  const raw = (part: "gross" | "fee" | "net") =>
    JSON.stringify({
      reporting_category: b.reporting_category, type: b.type, part, amount: b.amount, fee: b.fee, net: b.net, currency: b.currency,
      created: b.created, available_on: b.available_on, source: b.source,
      products: more.payment?.products ?? [], payment_link: more.payment?.paymentLink ?? null, amount_tax: more.payment?.amountTax ?? 0,
      payout: isPayout(b) ? b.source : null, arrival_date: more.payout?.arrival_date ?? null, livemode: more.livemode,
    });
  const txn = (external_id: string, amount_cents: number, description: string | null, part: "gross" | "fee" | "net"): Omit<SourceTxn, "account_id"> => ({
    source: "stripe", external_id, status: "posted", date: bizDate(ts), source_ts: ts, amount_cents, payee_raw: "Stripe", description, raw_json: raw(part),
  });
  if (!isSplit(b)) return [txn(b.id, b.net, (STRIPE_DESCRIPTION as Record<string, string>)[b.reporting_category] ?? `Stripe ${b.reporting_category}`, "net")];
  const gross = isPayment(b) ? more.payment?.products.map((p) => p.name).join(", ") || null : STRIPE_DESCRIPTION.dispute;
  return [txn(b.id, b.amount, gross, "gross"), ...(b.fee !== 0 ? [txn(`${b.id}:fee`, -b.fee, STRIPE_DESCRIPTION.fee, "fee")] : [])];
}

// ---- The HTTP adapter ----

/** Stripe's API with one account's key. */
export function httpStripe(key: string, f: typeof fetch = fetch): StripeSource {
  /**
   * GET a path; null when Stripe answers 404. A failure gives only the status: the sync names the account, and neither
   * the key nor an id appears.
   */
  async function get<T>(path: string, query: [string, string | number | undefined][] = []): Promise<T | null> {
    const q = new URLSearchParams();
    for (const [k, v] of query) if (v !== undefined) q.append(k, String(v));
    const qs = q.toString();
    const res = await f(`${STRIPE_API}${path}${qs ? `?${qs}` : ""}`, { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Failure(msg("{name} API 回應 {status}", { name: "Stripe", status: res.status }));
    return (await res.json()) as T;
  }
  const must = async <T>(path: string): Promise<T> => {
    const r = await get<T>(path);
    if (!r) throw new Failure(msg("{name} API 回應 {status}", { name: "Stripe", status: 404 }));
    return r;
  };
  return {
    account: async () => accountInfo(await must<StripeAccountRecord>("/account")),
    balance: async () => balanceOf(await must<StripeBalanceRecord>("/balance")),
    async page(at, limit = STRIPE_PAGE) {
      const body = await get<{ data: StripeBalanceTxnRecord[]; has_more: boolean }>("/balance_transactions", [["limit", limit], ["starting_after", at.after]]);
      const entries = body?.data ?? [];
      const last = entries.at(-1);
      return { entries, next: body?.has_more && last ? { after: last.id } : null };
    },
    async payment(sourceId) {
      // Only a charge (ch_…, py_…) leads to a Checkout Session or an invoice
      if (!/^(ch|py)_/.test(sourceId)) return paymentFrom(null, null);
      const charge = await get<StripeChargeRecord>(`/charges/${encodeURIComponent(sourceId)}`);
      if (!charge) return paymentFrom(null, null);
      const sessions = charge.payment_intent
        ? await get<{ data: StripeCheckoutSessionRecord[] }>("/checkout/sessions", [["payment_intent", charge.payment_intent], ["expand[]", "data.line_items.data.price.product"]])
        : null;
      const session = sessions?.data[0] ?? null;
      const invoice = !session && charge.invoice ? await get<StripeInvoiceRecord>(`/invoices/${encodeURIComponent(charge.invoice)}`, [["expand[]", "lines.data.price.product"]]) : null;
      return paymentFrom(session, invoice);
    },
    payout: (id) => get<StripePayoutRecord>(`/payouts/${encodeURIComponent(id)}`),
    async event(id) {
      const e = await get<StripeEventRecord>(`/events/${encodeURIComponent(id)}`);
      return e ? eventOf(e) : null;
    },
    balanceTxn: (id) => get<StripeBalanceTxnRecord>(`/balance_transactions/${encodeURIComponent(id)}`),
  };
}

/** Each configured account through Stripe's API. */
export const httpStripes = (f: typeof fetch = fetch): StripeConnect => (a) => httpStripe(a.key, f);

// ---- The in-memory adapter (tests) ----

/** One Stripe account's records, as its API returns them. */
export interface StripeRecords {
  account: StripeAccountRecord;
  balance: StripeBalanceRecord;
  /** Newest first */
  balanceTransactions?: StripeBalanceTxnRecord[];
  charges?: StripeChargeRecord[];
  checkoutSessions?: StripeCheckoutSessionRecord[];
  invoices?: StripeInvoiceRecord[];
  payouts?: StripePayoutRecord[];
  events?: StripeEventRecord[];
  /** What was asked for: "page:<after>", "payment:<source id>", "payout:<id>", "event:<id>", "balance_transaction:<id>" (filled in by the adapter) */
  reads?: string[];
}

/**
 * One Stripe account held in memory, for tests: it pages and answers like the API, with the same conversions, and
 * records what was asked in `records.reads`.
 */
export function memoryStripe(records: StripeRecords): StripeSource {
  const reads = (records.reads ??= []);
  return {
    account: async () => accountInfo(records.account),
    balance: async () => balanceOf(records.balance),
    async page(at, limit = STRIPE_PAGE) {
      reads.push(`page:${at.after ?? ""}`);
      const all = records.balanceTransactions ?? [];
      const from = at.after ? all.findIndex((b) => b.id === at.after) + 1 : 0;
      const entries = all.slice(from, from + limit);
      const last = entries.at(-1);
      return { entries, next: from + limit < all.length && last ? { after: last.id } : null };
    },
    async payment(sourceId) {
      reads.push(`payment:${sourceId}`);
      const charge = (records.charges ?? []).find((c) => c.id === sourceId);
      if (!charge) return paymentFrom(null, null);
      const session = (charge.payment_intent && (records.checkoutSessions ?? []).find((s) => s.payment_intent === charge.payment_intent)) || null;
      const invoice = (!session && charge.invoice && (records.invoices ?? []).find((i) => i.id === charge.invoice)) || null;
      return paymentFrom(session, invoice);
    },
    async payout(id) {
      reads.push(`payout:${id}`);
      return (records.payouts ?? []).find((p) => p.id === id) ?? null;
    },
    async event(id) {
      reads.push(`event:${id}`);
      const e = (records.events ?? []).find((x) => x.id === id);
      return e ? eventOf(e) : null;
    },
    async balanceTxn(id) {
      reads.push(`balance_transaction:${id}`);
      return (records.balanceTransactions ?? []).find((b) => b.id === id) ?? null;
    },
  };
}

/** Stripe accounts held in memory, by the key each is configured with; an unknown key fails as Stripe would (401). */
export function memoryStripes(byKey: Record<string, StripeRecords>): StripeConnect {
  return (a) => {
    const r = byKey[a.key];
    if (r) return memoryStripe(r);
    const refused = async (): Promise<never> => {
      throw new Failure(msg("{name} API 回應 {status}", { name: "Stripe", status: 401 }));
    };
    return { account: refused, balance: refused, page: refused, payment: refused, payout: refused, event: refused, balanceTxn: refused };
  };
}
