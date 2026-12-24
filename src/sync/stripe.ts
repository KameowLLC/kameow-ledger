// The Stripe sync: what the ledger does with what each configured Stripe account reports (ADR 0011). Each round of the
// daily sync and of 立刻同步 runs it before Mercury. Reading Stripe (configuration, paths, paging, currencies, how a
// balance transaction becomes 交易) is src/sync/stripe-source.ts, and importing its accounts within the run's writes is
// src/sync/import.ts; this file is the adapter between them: a Stripe account as an account of the ledger, the balance
// 餘額核對 compares, and recording each 交易 (recordStripeTxn, through src/ledger/write.ts), which the webhook does too.
import { conditionChecked, conditionEnded, conditionHolds, eventHappened } from "../alerts";
import { classifyDeterministic, loadContext, type ClassifyContext } from "../classify/engine";
import { listOf, msg, type Message } from "../i18n";
import { lockedPeriods } from "../ledger/periods";
import { sourceTxnsByExternalId, upsertSourceTxn, type SourceTxn, type Txn, type UpsertOpts, type UpsertResult } from "../ledger/write";
import { bizDate, fmtMoney, nowIso } from "../lib/util";
import { stripeTxnsRecorded } from "./stripe-deposits";
import { accountsListed, eventOutcome, importAccounts, importReport, wrote, type AccountListing, type RecordOutcome } from "./import";
import { MAX_WRITES_PER_RUN, type SourceStats } from "./round";
import type { WebhookOutcome } from "../webhook-delivery";
import { carriesSalesTax, stripeFacts } from "./stripe-facts";
import {
  isLiveKey, isPayment, isPayout, stripeAccounts, stripeExternalIds, stripeSourceTxns, STRIPE_PAGE,
  type StripeAccountConfig, type StripeBalanceTxnRecord, type StripeConnect, type StripePosition, type StripeSource,
} from "./stripe-source";

/** The ledger's id of a Stripe account */
export const stripeLedgerId = (stripeId: string) => `stripe_${stripeId}`;

/** Stripe accounts read, balance transactions seen, … (SourceStats) */
export type StripeSyncStats = SourceStats;

export interface StripeSyncOpts {
  today?: string;
  /** How many 交易 this run may write; what is left goes to Mercury (src/sync/round.ts) */
  budget?: number;
  /** Balance transactions per page (tests make it small) */
  pageSize?: number;
}

/**
 * Records one Stripe 交易 through src/ledger/write.ts (duplicates, closed months, late 交易 with their date kept in
 * source_date) and, when it is 已入帳 for the first time, hands it to the 分類 engine (固定對應, then 規則). A payment
 * with sales tax gets neither: it raises the stripe_sales_tax 警示 when it first arrives (ADR 0011 §11).
 */
export async function recordStripeTxn(db: D1Database, t: SourceTxn, existing: Txn | null, ctx: ClassifyContext, opts: Omit<UpsertOpts, "existing"> = {}): Promise<UpsertResult> {
  const r = await upsertSourceTxn(db, t, { ...opts, existing });
  if (r.becamePosted) await classifyDeterministic(db, r.id, ctx);
  if (r.outcome === "inserted" && carriesSalesTax(t)) {
    const f = stripeFacts(t.raw_json);
    await eventHappened(db, "stripe_sales_tax", r.id, msg("Stripe 收款 {date} {amount}（{products}）含銷售稅 {tax}：沒有套用規則，也不送 AI，留在待分類等你決定怎麼記。", {
      date: t.date, amount: fmtMoney(t.amount_cents), products: t.description ?? msg("沒有商品"), tax: fmtMoney(f.amountTax),
    }));
  }
  return r;
}

/** Where a balance transaction is recorded, and what the ledger already holds of it */
export interface StripeRecordAt extends Omit<UpsertOpts, "existing"> {
  /** The ledger's id of the Stripe account */
  accountId: string;
  livemode: boolean;
  /** The 交易 already in the ledger, by external id (those of this balance transaction at least) */
  known: Map<string, Txn>;
  ctx: ClassifyContext;
}

/**
 * Records one balance transaction as its one or two 交易 (recordStripeTxn), asking Stripe for a payment's products and a
 * payout's arrival day first. Only USD is kept (a balance in another currency raises stripe_currency in the sync), and a
 * balance transaction already recorded in full is not read again: it does not change once Stripe has made it. The sync
 * and the webhook both record through here.
 */
export async function recordStripeBalanceTxn(db: D1Database, source: StripeSource, b: StripeBalanceTxnRecord, at: StripeRecordAt): Promise<UpsertResult[]> {
  const { accountId, livemode, known, ctx, ...opts } = at;
  if (b.currency.toLowerCase() !== "usd" || stripeExternalIds(b).every((x) => known.has(x))) return [];
  const payment = isPayment(b) && b.source ? await source.payment(b.source) : null;
  const payout = isPayout(b) && b.source ? await source.payout(b.source) : null;
  const results: UpsertResult[] = [];
  for (const t of stripeSourceTxns(b, { payment, payout, livemode })) {
    results.push(await recordStripeTxn(db, { ...t, account_id: accountId }, known.get(t.external_id) ?? null, ctx, opts));
  }
  return results;
}

/** What the webhook did with one event */
export interface StripeEventOutcome {
  outcome: WebhookOutcome;
  /** The event's type, as Stripe's API gives it */
  type: string | null;
  balanceTxns: string[];
}

/**
 * Records what one webhook event is about. Nothing is taken from the posted body but the event id: the event is
 * read again from Stripe's API, and each balance transaction its object names is read by id and recorded like the sync
 * records it (recordStripeBalanceTxn), then what follows a recorded payout (stripeTxnsRecorded), as after the sync. The
 * daily sync stays the backstop.
 */
export async function ingestStripeEvent(db: D1Database, source: StripeSource, accountId: string, livemode: boolean, eventId: string, today = bizDate()): Promise<StripeEventOutcome> {
  const ev = await source.event(eventId);
  if (!ev) return { outcome: "not_found", type: null, balanceTxns: [] };
  if (!ev.balanceTxns.length) return { outcome: "ignored", type: ev.type, balanceTxns: [] };
  const ctx = await loadContext(db);
  const locked = await lockedPeriods(db);
  const outcomes: RecordOutcome[] = [];
  for (const id of ev.balanceTxns) {
    const b = await source.balanceTxn(id);
    if (!b) continue;
    const known = await sourceTxnsByExternalId(db, "stripe", stripeExternalIds(b));
    for (const r of await recordStripeBalanceTxn(db, source, b, { accountId, livemode, known, ctx, today, locked })) outcomes.push(r.outcome);
  }
  if (outcomes.some(wrote)) await stripeTxnsRecorded(db, ctx, outcomes.filter((o) => o === "inserted").length);
  return { outcome: eventOutcome(outcomes), type: ev.type, balanceTxns: ev.balanceTxns };
}

/**
 * Syncs every account STRIPE_ACCOUNTS (`raw`) lists. A value that does not read raises the stripe_config 警示 and
 * reads nothing; one that reads ends it. src/sync/import.ts imports the accounts, from the listings stripeListing gives,
 * and then follows what recorded Stripe 交易 mean for the Mercury deposits (stripeTxnsRecorded). An account that cannot be
 * read is named in the failure by its name, never its key.
 */
export async function syncStripe(db: D1Database, raw: string | undefined, connect: StripeConnect, opts: StripeSyncOpts = {}): Promise<StripeSyncStats> {
  const { accounts, problem } = stripeAccounts(raw);
  if (problem) {
    await conditionHolds(db, "stripe_config", null, problem);
    return { accounts: 0, seen: 0, inserted: 0, updated: 0, blocked: 0, more: false, pending_accounts: 0 };
  }
  await conditionEnded(db, "stripe_config", null);

  /** Each account read: the stripe_currency 警示's message, or null when it holds US dollars only */
  const currency = new Map<string, Message | null>();
  const imported = await importAccounts(db, "stripe", accounts.map((config) => ({
    unread: (error) => msg("讀 Stripe 帳戶「{account}」時，{error}", { account: config.name, error }),
    open: () => stripeListing(db, connect(config), config, opts.pageSize ?? STRIPE_PAGE, currency),
  })), { today: opts.today ?? bizDate(), budget: opts.budget ?? MAX_WRITES_PER_RUN, askedAt: nowIso() });
  await conditionChecked(db, "stripe_currency", currency);
  if (imported.stats.accounts) await stripeTxnsRecorded(db, imported.ctx, imported.stats.inserted);
  return importReport(imported, imported.stats);
}

/**
 * A Stripe account's listing of balance transactions, as the import reads it: an account of the ledger of kind 'bank',
 * subtype and source 'stripe', opened on the day Stripe created it, in Wyoming time. The balance 餘額核對 compares is its
 * USD balance; one in another currency goes to `currency`.
 */
async function stripeListing(db: D1Database, source: StripeSource, config: StripeAccountConfig, pageSize: number, currency: Map<string, Message | null>): Promise<AccountListing<StripeBalanceTxnRecord, StripePosition>> {
  const askedAt = nowIso();
  const info = await source.account();
  const balance = await source.balance();
  const id = stripeLedgerId(info.id);
  currency.set(
    id,
    balance.otherCurrencies.length
      ? msg("Stripe 帳戶「{account}」有美元以外的餘額（{currencies}）。帳上只記美元，餘額核對只比美元的部分；這些款項要另外處理。", { account: config.name, currencies: listOf(balance.otherCurrencies) })
      : null,
  );
  return {
    account: { id, name: config.name, subtype: "stripe", source: "stripe", external_id: info.id, opening_date: bizDate(info.createdAt), balance_cents: balance.cents, balance_at: askedAt },
    first: () => ({}),
    page: (at) => source.page(at, pageSize),
    newestFirst: true,
    externalIds: stripeExternalIds,
    record: async (b, known, at) => (await recordStripeBalanceTxn(db, source, b, { accountId: id, livemode: isLiveKey(config.key), known, ...at })).map((r) => r.outcome),
  };
}

/**
 * STRIPE_ACCOUNTS is not set: nothing is read. The 警示 of a bad value and of a sync that failed end, as no sync will end
 * them, and the Stripe accounts of an installation that had some are 停用.
 */
export async function stripeNotConfigured(db: D1Database): Promise<void> {
  await conditionEnded(db, "stripe_config", null);
  await conditionEnded(db, "job_failed", "stripe_sync");
  await accountsListed(db, "stripe", new Map(), nowIso());
}
