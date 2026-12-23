// The Stripe sync: what the ledger does with what each configured Stripe account reports (ADR 0011). Each round of the
// daily sync and of 立刻同步 runs it before Mercury. Reading Stripe (configuration, paths, paging, currencies, how a
// balance transaction becomes 交易) is src/sync/stripe-source.ts; this file keeps the ledger's part: one money_accounts
// row per Stripe account and the balance 餘額核對 compares, how far a listing is read, the write budget it shares with
// Mercury, where an import cut short goes on, and recording each 交易 (recordStripeTxn, through src/ledger/write.ts).
import { conditionChecked, conditionEnded, conditionHolds, eventHappened } from "../alerts";
import { classifyDeterministic, loadContext, type ClassifyContext } from "../classify/engine";
import { lockedPeriods } from "../ledger/periods";
import { sourceTxnsByExternalId, upsertSourceTxn, type SourceTxn, type Txn, type UpsertOpts, type UpsertResult } from "../ledger/write";
import { bizDate, fmtMoney, nowIso } from "../lib/util";
import { stripeTxnsRecorded } from "./stripe-deposits";
import { MAX_WRITES_PER_RUN, type SourceStats } from "./round";
import { carriesSalesTax, stripeFacts } from "./stripe-facts";
import {
  isLiveKey, isPayment, isPayout, stripeAccounts, stripeExternalIds, stripeSourceTxns, STRIPE_PAGE,
  type StripeBalanceTxnRecord, type StripeConnect, type StripePosition, type StripeSource,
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
    await eventHappened(db, "stripe_sales_tax", r.id,
      `Stripe 收款 ${t.date} ${fmtMoney(t.amount_cents)}（${t.description ?? "沒有商品"}）含銷售稅 ${fmtMoney(f.amountTax)}：沒有套用規則，也不送 AI，留在待分類等你決定怎麼記。`);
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
  /** ingested (a 交易 written), unchanged, blocked, ignored (no balance transaction), not_found (Stripe has no such event) */
  outcome: "ingested" | "unchanged" | "blocked" | "ignored" | "not_found";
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
  let written = 0;
  let inserted = 0;
  let blocked = 0;
  for (const id of ev.balanceTxns) {
    const b = await source.balanceTxn(id);
    if (!b) continue;
    const known = await sourceTxnsByExternalId(db, "stripe", stripeExternalIds(b));
    for (const r of await recordStripeBalanceTxn(db, source, b, { accountId, livemode, known, ctx, today, locked })) {
      if (r.outcome === "inserted" || r.outcome === "updated") written++;
      if (r.outcome === "inserted") inserted++;
      if (r.outcome === "blocked") blocked++;
    }
  }
  if (written) await stripeTxnsRecorded(db, ctx, inserted);
  return { outcome: written ? "ingested" : blocked ? "blocked" : "unchanged", type: ev.type, balanceTxns: ev.balanceTxns };
}

/**
 * Syncs every account STRIPE_ACCOUNTS (`raw`) lists. A value that does not read raises the stripe_config 警示 and
 * reads nothing; one that reads ends it. Each account is created when first seen (kind 'bank', subtype and source
 * 'stripe', opened on the day Stripe created it, in Wyoming time, with an opening balance of 0) and its USD balance kept
 * for 餘額核對; a balance in another currency raises stripe_currency. Then its balance transactions, newest first, until
 * a page changes nothing (an import cut short reads on to the oldest) or the run's writes are spent; a balance
 * transaction already in the ledger is not read again, and only a new payment's products are asked for. An account that
 * cannot be read does not stop the others: the run fails at the end, naming each account by its name (never its key).
 */
export async function syncStripe(db: D1Database, raw: string | undefined, connect: StripeConnect, opts: StripeSyncOpts = {}): Promise<StripeSyncStats> {
  const stats: StripeSyncStats = { accounts: 0, seen: 0, inserted: 0, updated: 0, blocked: 0, more: false, pending_accounts: 0 };
  const { accounts, problem } = stripeAccounts(raw);
  if (problem) {
    await conditionHolds(db, "stripe_config", null, problem);
    return stats;
  }
  await conditionEnded(db, "stripe_config", null);

  const today = opts.today ?? bizDate();
  const pageSize = opts.pageSize ?? STRIPE_PAGE;
  let budget = opts.budget ?? MAX_WRITES_PER_RUN;
  const ctx = await loadContext(db);
  const locked = await lockedPeriods(db);
  const failed: string[] = [];
  const currency = new Map<string, string | null>();

  for (const config of accounts) {
    try {
      const source = connect(config);
      const livemode = isLiveKey(config.key);
      const info = await source.account();
      const balance = await source.balance();
      const id = stripeLedgerId(info.id);
      const now = nowIso();
      await db
        .prepare(
          `INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_balance_cents, opening_date, source_balance_cents, source_balance_at)
           VALUES (?, ?, 'bank', 'stripe', 'stripe', ?, 0, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, source_balance_cents = excluded.source_balance_cents, source_balance_at = excluded.source_balance_at`,
        )
        .bind(id, config.name, info.id, bizDate(info.createdAt), balance.cents, now)
        .run();
      currency.set(
        id,
        balance.otherCurrencies.length
          ? `Stripe 帳戶「${config.name}」有美元以外的餘額（${balance.otherCurrencies.join("、")}）。帳上只記美元，餘額核對只比美元的部分；這些款項要另外處理。`
          : null,
      );
      stats.accounts++;

      // The listing: an import cut short goes on after the last balance transaction it recorded
      const row = await db.prepare("SELECT sync_position FROM money_accounts WHERE id = ?").bind(id).first<{ sync_position: string | null }>();
      const saved = row?.sync_position ? (JSON.parse(row.sync_position) as StripePosition) : null;
      let at: StripePosition = saved ?? {};
      let cut = false;
      listing: while (true) {
        if (budget <= 0) {
          cut = true;
          break;
        }
        const page = await source.page(at, pageSize);
        const known = await sourceTxnsByExternalId(db, "stripe", page.entries.flatMap(stripeExternalIds));
        let changed = 0;
        for (const b of page.entries) {
          if (budget <= 0) {
            cut = true;
            break listing;
          }
          stats.seen++;
          for (const r of await recordStripeBalanceTxn(db, source, b, { accountId: id, livemode, known, ctx, today, locked })) {
            if (r.outcome === "inserted") stats.inserted++;
            if (r.outcome === "updated") stats.updated++;
            if (r.outcome === "blocked") stats.blocked++;
            if (r.outcome === "inserted" || r.outcome === "updated") {
              budget--;
              changed++;
            }
          }
          at = { after: b.id };
        }
        // Newest first: once a page changes nothing, the rest is older and in the ledger already
        if (!page.next || (!saved && changed === 0)) break;
        at = page.next;
      }

      if (cut) {
        await db.prepare("UPDATE money_accounts SET sync_position = ? WHERE id = ?").bind(JSON.stringify(at), id).run();
        stats.more = true;
        stats.pending_accounts++;
      } else {
        await db.prepare("UPDATE money_accounts SET last_synced_at = ?, sync_position = NULL WHERE id = ?").bind(now, id).run();
      }
    } catch (e) {
      failed.push(`讀 Stripe 帳戶「${config.name}」時，${e instanceof Error ? e.message : String(e)}`);
    }
  }
  await conditionChecked(db, "stripe_currency", currency);
  if (stats.accounts) await stripeTxnsRecorded(db, ctx, stats.inserted);
  if (failed.length) throw new Error(failed.join("；"));
  return stats;
}

/** STRIPE_ACCOUNTS is not set: nothing is read, and a stripe_config 警示 left from a bad value ends. */
export const stripeNotConfigured = (db: D1Database) => conditionEnded(db, "stripe_config", null);
