// Importing what a source lists into the ledger, the same for every source: its accounts kept in money_accounts, each
// one's listing read page by page and recorded, within the writes the run may make. An import those writes cut short
// goes on in the next run where it stopped, and an account that cannot be read does not stop the others.
//
// What differs between the sources is their adapter, one AccountListing per account: where its listing starts, its
// pages, and how an entry is recorded (src/sync/mercury.ts, src/sync/stripe.ts). This module alone reads and writes how
// far an account has been read:
// - `sync_position`: where an import cut short goes on (Position); NULL when none is under way.
// - `last_synced_at`: when the source reported the balance everything has been read up to. Whether an account's balance
//   can be compared follows from these two: readToBalanceSql in src/ledger/accounts.ts.
// - `read_to`, of a listing that gives the newest first: the newest entry there was then. A run reads down to it at least.
//   That a page has nothing new does not mean that what is below it is in the ledger: a run that failed after it, a
//   webhook or another run at the same time may have recorded that page and nothing else.
// Two runs at once (the daily one and 立刻同步) read an account each on its own, and every entry is recorded once.
import { loadContext, type ClassifyContext } from "../classify/engine";
import { PartialFailure } from "../job-runs";
import { lockedPeriods } from "../ledger/periods";
import { sourceTxnsByExternalId, type SourceTxn, type Txn, type UpsertResult } from "../ledger/write";
import type { WebhookOutcome } from "../webhook-delivery";
import type { SourceStats } from "./round";

/** What became of a source's 交易. bad_date and other_account say why it was not written (recordMercuryTxn). */
export type RecordOutcome = UpsertResult["outcome"] | "bad_date" | "other_account";

/** Something was written: what a run's writes count, and what tells a page with news from one the ledger has already. */
export const wrote = (o: RecordOutcome) => o === "inserted" || o === "updated";
/** What became of a webhook event, from what recording its 交易 did: written when one was, else what kept them out. */
export const eventOutcome = (outcomes: RecordOutcome[]): WebhookOutcome =>
  outcomes.some(wrote) ? "ingested" : (outcomes.filter((o) => !wrote(o)).find((o) => o !== "unchanged") ?? "unchanged");

/** What recording an entry needs of the ledger, read once for a whole run */
export interface RecordAt {
  /** The 規則 and settings classification uses */
  ctx: ClassifyContext;
  today: string;
  /** The closed months */
  locked: Set<string>;
}

/** One account of a source and its listing of 交易. E: an entry of the listing. P: where a page starts, kept as JSON. */
export interface AccountListing<E, P> {
  /** Its row in money_accounts: made when first seen, its name and balance kept up to date */
  account: {
    id: string;
    name: string;
    subtype: string;
    source: SourceTxn["source"];
    external_id: string;
    /** The day the source opened it. Its 期初餘額 is 0: every 交易 from then on is imported */
    opening_date: string;
    /** The balance the source reports, and when it did */
    balance_cents: number;
    balance_at: string;
  };
  /** The first page of a run that starts the listing. `last_synced_at`: when it was last read to the end (null: never) */
  first(row: { opening_date: string; last_synced_at: string | null }): P;
  page(at: P): Promise<{ entries: E[]; next: P | null }>;
  /** The listing gives the newest first, not the oldest */
  newestFirst: boolean;
  /** The external ids an entry is recorded under */
  externalIds(e: E): string[];
  /** Records an entry. `known`: the 交易 the ledger already has under its external ids */
  record(e: E, known: Map<string, Txn>, at: RecordAt): Promise<RecordOutcome[]>;
  /** What is recorded once the listing has been read, although it did not show it (`seen`: the external ids it did) */
  unlisted?(seen: ReadonlySet<string>): AsyncIterable<E>;
}

/** An account to import, before it is read. `what` is what a failure says was being read, in the ledger's names. */
export interface AccountToImport<E, P> {
  what: string;
  open: () => Promise<AccountListing<E, P>>;
}

export interface ImportResult {
  stats: SourceStats;
  /** The accounts that failed, each with what was being read */
  failed: { what: string; error: unknown }[];
  /** What it classified with */
  ctx: ClassifyContext;
}

/** Where an import cut short goes on */
interface Position<P> {
  page: P;
  /** Of a listing that gives the newest first: the newest entry when this reading of it began, and the one it reads down to (none: to the end) */
  newest?: string | null;
  downTo?: string | null;
}

/** The account's row, made or brought up to date, and how far it has been read. */
async function saveAccount<E, P>(db: D1Database, a: AccountListing<E, P>["account"]) {
  return (await db
    .prepare(
      `INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_balance_cents, opening_date, source_balance_cents, source_balance_at)
       VALUES (?, ?, 'bank', ?, ?, ?, 0, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, subtype = excluded.subtype, source_balance_cents = excluded.source_balance_cents, source_balance_at = excluded.source_balance_at
       RETURNING opening_date, last_synced_at, sync_position, read_to`,
    )
    .bind(a.id, a.name, a.subtype, a.source, a.external_id, a.opening_date, a.balance_cents, a.balance_at)
    .first<{ opening_date: string; last_synced_at: string | null; sync_position: string | null; read_to: string | null }>())!;
}

/**
 * Imports the accounts in order. `budget`: how many 交易 the run may write, checked before each entry (an entry is
 * recorded whole, so one that makes two 交易 may go one over). An account it did not read to the end, because the writes
 * ran out or its reading failed, is counted in `pending_accounts` and gone on with in the next run.
 */
export async function importAccounts<E, P>(db: D1Database, accounts: AccountToImport<E, P>[], opts: { today: string; budget: number }): Promise<ImportResult> {
  const at: RecordAt = { ctx: await loadContext(db), today: opts.today, locked: await lockedPeriods(db) };
  const stats: SourceStats = { accounts: 0, seen: 0, inserted: 0, updated: 0, blocked: 0, more: false, pending_accounts: 0 };
  const failed: ImportResult["failed"] = [];
  let budget = opts.budget;

  /** Records an entry; whether it wrote anything. */
  async function record(a: AccountListing<E, P>, e: E, known: Map<string, Txn>): Promise<boolean> {
    const outcomes = await a.record(e, known, at);
    for (const o of outcomes) {
      if (o === "inserted") stats.inserted++;
      if (o === "updated") stats.updated++;
      if (o === "blocked") stats.blocked++;
      if (wrote(o)) budget--;
    }
    return outcomes.some(wrote);
  }

  /** Reads an account's listing to its end. False when the writes ran out first: the next run goes on from there. */
  async function importAccount(a: AccountListing<E, P>): Promise<boolean> {
    const { id, source, balance_at } = a.account;
    const row = await saveAccount(db, a.account);
    const inLedger = (entries: E[]) => sourceTxnsByExternalId(db, source, entries.flatMap((e) => a.externalIds(e)));
    let position: Position<P> = row.sync_position ? (JSON.parse(row.sync_position) as Position<P>) : { page: a.first(row), downTo: row.read_to };
    /** Keeps how far this run got, unless one that began after it has read the account to its end meanwhile */
    const keep = (columns: string, ...binds: (string | null)[]) =>
      db.prepare(`UPDATE money_accounts SET ${columns} WHERE id = ? AND COALESCE(last_synced_at, '') <= ?`).bind(...binds, id, balance_at).run();
    // The page is read again next time: what this run recorded of it is in the ledger by then and costs no write
    const cutShort = async () => {
      await keep("sync_position = ?", JSON.stringify(position));
      return false;
    };
    let resumed = row.sync_position !== null;
    /** The entry to read down to has been seen */
    let reached = false;
    const seen = new Set<string>();

    while (true) {
      if (budget <= 0) return cutShort();
      const { entries, next } = await a.page(position.page);
      if (a.newestFirst && entries.length) position.newest ??= a.externalIds(entries[0])[0];
      const known = await inLedger(entries);
      let news = false;
      for (const e of entries) {
        if (budget <= 0) return cutShort();
        stats.seen++;
        for (const x of a.externalIds(e)) {
          seen.add(x);
          reached ||= x === position.downTo;
        }
        if (await record(a, e, known)) news = true;
      }
      // Newest first: once down to that entry, and on a page the ledger has already, the rest is in the ledger too
      if (next && !(reached && !news)) {
        position = { ...position, page: next };
        continue;
      }
      if (!a.newestFirst || !resumed) break;
      // What the source made since the import was cut short is at the top, above what that run began with
      position = { page: a.first(row), downTo: position.newest };
      resumed = false;
      reached = false;
    }
    for await (const e of a.unlisted?.(seen) ?? []) {
      if (budget <= 0) return cutShort();
      await record(a, e, await inLedger([e]));
    }
    await keep("last_synced_at = ?, read_to = ?, sync_position = NULL", balance_at, position.newest ?? null);
    return true;
  }

  for (const { what, open } of accounts) {
    try {
      const listing = await open();
      stats.accounts++;
      stats.pending_accounts++;
      if (await importAccount(listing)) stats.pending_accounts--;
    } catch (error) {
      failed.push({ what, error });
    }
  }
  stats.more = stats.pending_accounts > 0;
  return { stats, failed, ctx: at.ctx };
}

/** What the source's job reports: its stats, or, when an account failed, a PartialFailure that names each and holds them. */
export function importReport<S extends SourceStats>({ failed }: ImportResult, stats: S): S {
  if (!failed.length) return stats;
  const message = failed.map((f) => `讀${f.what}時，${f.error instanceof Error ? f.error.message : String(f.error)}`).join("；");
  throw new PartialFailure(message, stats, { cause: failed[0].error });
}
