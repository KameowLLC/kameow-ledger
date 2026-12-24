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
// Two runs at once (the daily one and 立刻同步) read an account each on its own, and every entry is recorded once. What
// they write of the accounts goes by when the source was asked, not by which answer came or which run ends last.
//
// An entry can still be missed: one above it left the listing between two runs of an import, it came in below what a day's
// run reads, or its change was kept out by a month closed then. The balance shows it: while the 帳上餘額 disagrees with
// the source's, an account's listing is read again from its beginning. So is, once, that of an account closed at the source.
//
// Which accounts are in use is kept here too (`active`, accountsListed): those the source lists. One that is not can still
// have 交易 the ledger waits for (AccountTxns.unlisted), which are asked for as before.
import { alertOpen, conditionEnded, eventHappened, eventSettled, openAlerts } from "../alerts";
import { loadContext, type ClassifyContext } from "../classify/engine";
import { kept, listOf, msg, stored, type Message, type Value } from "../i18n";
import { PartialFailure } from "../job-runs";
import { bookBalanceSql, readToBalanceSql } from "../ledger/accounts";
import { lockedPeriods } from "../ledger/periods";
import { sourceTxnsByExternalId, type SourceTxn, type Txn, type UpsertResult } from "../ledger/write";
import { saidBy } from "../lib/errors";
import { fmtMoney } from "../lib/util";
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
  /** The 交易 a closed month keeps a change of the source out of (UpsertOpts) */
  keptOut: Set<string>;
}

/** The 交易 of one account of a source, one by one. E: what the source gives of one, an entry of its listing. */
export interface AccountTxns<E> {
  /** The external ids an entry is recorded under */
  externalIds(e: E): string[];
  /** Records an entry. `known`: the 交易 the ledger already has under its external ids */
  record(e: E, known: Map<string, Txn>, at: RecordAt): Promise<RecordOutcome[]>;
  /** What the ledger waits for of the account and its listing did not show (`seen`: the external ids it did) */
  unlisted?(seen: ReadonlySet<string>): AsyncIterable<E>;
}

/** One account of a source and its listing of 交易. P: where a page starts, kept as JSON. */
export interface AccountListing<E, P> extends AccountTxns<E> {
  /** Its row in money_accounts: made when first seen, its name and balance kept up to date */
  account: {
    id: string;
    /** What the ledger calls it: the source's own name for it, or a Message for one it does not name */
    name: Value;
    subtype: string;
    source: SourceTxn["source"];
    external_id: string;
    /** The day the source opened it. Its 期初餘額 is 0: every 交易 from then on is imported */
    opening_date: string;
    /** The balance the source reports, and when it was asked for: it is at least as new */
    balance_cents: number;
    balance_at: string;
  };
  /** The first page of a run that starts the listing. `last_synced_at`: when it was last read to the end (null: never) */
  first(row: { opening_date: string; last_synced_at: string | null }): P;
  page(at: P): Promise<{ entries: E[]; next: P | null }>;
  /** The listing gives the newest first, not the oldest */
  newestFirst: boolean;
}

/** An account to import, before it is read. */
export interface AccountToImport<E, P> {
  /** What is said when it cannot be read, in the ledger's names: 「讀 Checking 的交易時，…」 */
  unread: (error: Value) => Message;
  open: () => Promise<AccountListing<E, P>>;
  /** Closed at the source: in use until it has been read once more, from its beginning to its end */
  closed?: boolean;
}

export interface ImportOpts<E> {
  today: string;
  /** How many 交易 the run may write */
  budget: number;
  /** When the source was asked for its accounts */
  askedAt: string;
  /** The accounts the ledger has that are not read: only what it waits for of them is asked for. `unread` as above */
  notRead?: { unread: (error: Value) => Message; txns: AccountTxns<E> }[];
}

export interface ImportResult {
  stats: SourceStats;
  /** The accounts that failed, each with what is said of it */
  failed: { said: Message; error: unknown }[];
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

/** The position a run saved. One from before migration 0027 (or saved by that version since) is the page alone. */
function savedPosition<P>(json: string): Position<P> {
  const saved = JSON.parse(json) as Position<P> | (P & { page?: undefined });
  return saved.page === undefined ? { page: saved as P } : (saved as Position<P>);
}

/** The account's row, made or brought up to date, and how far it has been read. A balance reported since stays. */
async function saveAccount<E, P>(db: D1Database, a: AccountListing<E, P>["account"]) {
  return (await db
    .prepare(
      `INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_balance_cents, opening_date, source_balance_cents, source_balance_at)
       VALUES (?, ?, 'bank', ?, ?, ?, 0, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, subtype = excluded.subtype,
         source_balance_cents = iif(excluded.source_balance_at >= COALESCE(source_balance_at, ''), excluded.source_balance_cents, source_balance_cents),
         source_balance_at = MAX(excluded.source_balance_at, COALESCE(source_balance_at, ''))
       RETURNING opening_date, last_synced_at, sync_position, read_to`,
    )
    .bind(a.id, stored(a.name), a.subtype, a.source, a.external_id, a.opening_date, a.balance_cents, a.balance_at)
    .first<{ opening_date: string; last_synced_at: string | null; sync_position: string | null; read_to: string | null }>())!;
}

/**
 * The accounts the source has in use (ledger ids, each with when it reported the balance), as a list read `at` says; no
 * other when `complete`. One it no longer has is 停用: nothing brings its balance up to date any more, so 餘額核對 and
 * 關帳 leave it out, and a 警示 says once what it was left at. The 警示 comes first: a run that ends before the rest leaves it
 * to the next one. One listed again is back in use. What a later list has said of an account since stands: `source_balance_at`
 * is when the source was last heard of it, the list that no longer had it included.
 */
export async function accountsListed(db: D1Database, source: SourceTxn["source"], listed: ReadonlyMap<string, string>, at: string, complete = true): Promise<void> {
  const { results } = await db
    .prepare(
      `SELECT a.id, a.name, a.active, a.source_balance_cents AS source_cents, COALESCE(a.source_balance_at, '') AS reported, ${bookBalanceSql()} AS book_cents, ${readToBalanceSql("a")} AS is_read
       FROM money_accounts a WHERE a.source = ?`,
    )
    .bind(source)
    .all<{ id: string; name: string; active: number; source_cents: number | null; reported: string; book_cents: number; is_read: number }>();
  const saidGone = new Set((await openAlerts(db, { kinds: ["account_gone"], limit: 1000 })).map((a) => a.ref));
  for (const a of results) {
    const inUse = listed.has(a.id);
    const asOf = listed.get(a.id) ?? at;
    if (a.reported > asOf || (!inUse && !complete)) continue;
    if (inUse && saidGone.has(a.id)) await eventSettled(db, "account_gone", a.id);
    if (inUse === !!a.active) continue;
    if (!inUse) {
      for (const kind of ["balance_mismatch", "stripe_currency"] as const) await conditionEnded(db, kind, a.id);
      await eventHappened(db, "account_gone", a.id, msg("{source} 已經沒有帳戶「{account}」：系統把它停用，不再同步和核對餘額，也不會再擋關帳。帳上餘額停在 {book}{reported}。{unread}{unpaid}", {
        source: source === "stripe" ? "Stripe" : "Mercury",
        account: kept(a.name),
        book: fmtMoney(a.book_cents),
        reported: a.source_cents !== null && a.source_cents !== a.book_cents ? msg("，最後回報的餘額是 {amount}", { amount: fmtMoney(a.source_cents) }) : "",
        unread: a.is_read ? "" : msg("它的交易沒有全部讀進來。"),
        unpaid: source === "stripe" && a.book_cents > 0 ? msg("裡面還有沒撥款的錢：先把它加回 STRIPE_ACCOUNTS，等錢都撥到 Mercury 再拿掉，不然那些撥款會被當成收入再算一次。") : "",
      }));
    }
    await db.prepare("UPDATE money_accounts SET active = ?1, source_balance_at = ?2 WHERE id = ?3 AND COALESCE(source_balance_at, '') <= ?2").bind(inUse ? 1 : 0, asOf, a.id).run();
  }
}

/**
 * Imports the source's accounts, all it lists, in order. The `budget` is checked before each entry (an entry is recorded
 * whole, so one that makes two 交易 may go one over). An account it did not read to the end, because the writes ran out or
 * its reading failed, is counted in `pending_accounts` and gone on with in the next run.
 */
export async function importAccounts<E, P>(db: D1Database, source: SourceTxn["source"], accounts: AccountToImport<E, P>[], opts: ImportOpts<E>): Promise<ImportResult> {
  const keptOut = new Set((await openAlerts(db, { kinds: ["locked_change"], limit: 1000 })).map((a) => a.ref!));
  const at: RecordAt = { ctx: await loadContext(db), today: opts.today, locked: await lockedPeriods(db), keptOut };
  const stats: SourceStats = { accounts: 0, seen: 0, inserted: 0, updated: 0, blocked: 0, more: false, pending_accounts: 0 };
  const failed: ImportResult["failed"] = [];
  const inUse = new Map<string, string>();
  let opened = 0;
  let budget = opts.budget;

  const inLedger = (a: AccountTxns<E>, entries: E[]) => sourceTxnsByExternalId(db, source, entries.flatMap((e) => a.externalIds(e)));

  /** Records an entry; whether it wrote anything. */
  async function record(a: AccountTxns<E>, e: E, known: Map<string, Txn>): Promise<boolean> {
    const outcomes = await a.record(e, known, at);
    for (const o of outcomes) {
      if (o === "inserted") stats.inserted++;
      if (o === "updated") stats.updated++;
      if (o === "blocked") stats.blocked++;
      if (wrote(o)) budget--;
    }
    return outcomes.some(wrote);
  }

  /** Records what the ledger waits for of an account, one by one. False when the writes ran out first. */
  async function importUnlisted(a: AccountTxns<E>, seen: ReadonlySet<string>): Promise<boolean> {
    for await (const e of a.unlisted?.(seen) ?? []) {
      if (budget <= 0) return false;
      await record(a, e, await inLedger(a, [e]));
    }
    return true;
  }

  /** Reads an account's listing to its end. False when the writes ran out first: the next run goes on from there. */
  async function importAccount(a: AccountListing<E, P>, closed: boolean): Promise<boolean> {
    const { id, balance_at } = a.account;
    const row = await saveAccount(db, a.account);
    // From the beginning, as if it had never been read: something is missing or has changed out of a day's reach, or it
    // is read for the last time
    const from = closed || (await alertOpen(db, "balance_mismatch", id)) ? { ...row, last_synced_at: null, read_to: null } : row;
    const beginning = (): Position<P> => ({ page: a.first(from), downTo: from.read_to });
    let resumed = row.sync_position !== null && !closed;
    let position = resumed ? savedPosition<P>(row.sync_position!) : beginning();
    /** Keeps how far this run got, unless one that began after it has read the account to its end meanwhile */
    const keep = (columns: string, ...binds: (string | null)[]) =>
      db.prepare(`UPDATE money_accounts SET ${columns} WHERE id = ? AND COALESCE(last_synced_at, '') <= ?`).bind(...binds, id, balance_at).run();
    // The page is read again next time: what this run recorded of it is in the ledger by then and costs no write
    const cutShort = async () => {
      await keep("sync_position = ?", JSON.stringify(position));
      return false;
    };
    /** The page to read is the one an earlier run stopped at */
    let atSaved = resumed;
    /** The entry to read down to has been seen */
    let reached = false;
    const seen = new Set<string>();

    while (true) {
      if (budget <= 0) return cutShort();
      const read = await a.page(position.page).catch((error: unknown) => {
        if (!atSaved) throw error;
      });
      if (!read) {
        // The source may not go on from there any more (the card's listing goes on after a 交易, which Mercury may no
        // longer have). When it does not answer at all, neither does this, and the position stays for the next run.
        position = beginning();
        resumed = atSaved = false;
        continue;
      }
      atSaved = false;
      const { entries, next } = read;
      if (a.newestFirst && entries.length) position.newest ??= a.externalIds(entries[0])[0];
      const known = await inLedger(a, entries);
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
    if (!(await importUnlisted(a, seen))) return cutShort();
    await keep("last_synced_at = ?, read_to = ?, sync_position = NULL", balance_at, position.newest ?? null);
    return true;
  }

  for (const { unread, open, closed } of accounts) {
    try {
      const listing = await open();
      opened++;
      inUse.set(listing.account.id, listing.account.balance_at);
      stats.accounts++;
      stats.pending_accounts++;
      if (!(await importAccount(listing, !!closed))) continue;
      stats.pending_accounts--;
      if (closed) inUse.delete(listing.account.id);
    } catch (error) {
      failed.push({ said: unread(saidBy(error)), error });
    }
  }
  stats.more = stats.pending_accounts > 0;
  // An account that did not open may be any of those the ledger has
  await accountsListed(db, source, inUse, opts.askedAt, opened === accounts.length);
  for (const { unread, txns } of opts.notRead ?? []) {
    try {
      await importUnlisted(txns, new Set());
    } catch (error) {
      failed.push({ said: unread(saidBy(error)), error });
    }
  }
  return { stats, failed, ctx: at.ctx };
}

/** What the source's job reports: its stats, or, when an account failed, a PartialFailure that names each and holds them. */
export function importReport<S extends SourceStats>({ failed }: ImportResult, stats: S): S {
  if (!failed.length) return stats;
  throw new PartialFailure(listOf(failed.map((f) => f.said), "；"), stats, { cause: failed[0].error });
}
