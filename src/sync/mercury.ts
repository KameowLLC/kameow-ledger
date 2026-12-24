// The Mercury sync: what the ledger does with what Mercury lists (bank accounts, the credit card, Treasury), every day
// and on 立刻同步. Reading Mercury (paths, paging, signs) is src/sync/mercury-source.ts, and importing its accounts within
// the run's writes is src/sync/import.ts; this file is the adapter between them: what an account is called, how far back
// its listing is read, the 交易 the listing no longer shows but the ledger waits for, and recording each 交易
// (recordMercuryTxn, through src/ledger/write.ts), which the webhook does too.
import { classifyDeterministic, loadContext, type ClassifyContext } from "../classify/engine";
import { sourceTxnsByExternalId, upsertSourceTxn, voidMissingSourceTxn, type SourceTxn, type Txn, type UpsertOpts, type UpsertResult } from "../ledger/write";
import { conditionChecked, eventHappened, openAlerts } from "../alerts";
import { kept, listOf, msg, said, type Message, type Value } from "../i18n";
import { openPeriodSql } from "../ledger/periods";
import { Failure, saidBy } from "../lib/errors";
import { addDays, bizDate, fmtMoney, normalizeDay, nowIso } from "../lib/util";
import { startAt, type MercuryEntry, type MercurySource, type Position, type SourceAccount, type TreasuryTxn } from "./mercury-source";
import { eventOutcome, importAccounts, importReport, type AccountListing, type AccountTxns } from "./import";
import { MAX_WRITES_PER_RUN, type SourceStats } from "./round";
import type { WebhookOutcome } from "../webhook-delivery";

/**
 * A first import starts this many days before the account was opened. Mercury's `start` filters by the day a 交易 was
 * created: one created before the opening and posted after it (a check deposit, say) would otherwise be missed, and the
 * balance would never agree.
 */
export const HISTORY_LOOKBACK_DAYS = 60;

/** A Mercury account in the ledger: its id in money_accounts, and its subtype */
interface LedgerAccount {
  id: string;
  subtype: string;
}

/** The ledger's id of a Mercury account */
const ledgerId = (mercuryId: string) => `mercury_${mercuryId}`;

/** A Mercury 交易 as the ledger records it: in the ledger's account. */
const ledgerTxn = (e: MercuryEntry, account: LedgerAccount): SourceTxn => ({ ...e.txn, account_id: account.id });

/**
 * What the ledger calls a Mercury account: a bank account by Mercury's name; the card and Treasury, which it does not
 * name, here.
 */
function accountName(a: SourceAccount, all: SourceAccount[]): Value {
  if (a.type === "deposit") return a.name ?? "";
  const name = a.type === "credit" ? msg("Mercury 信用卡") : "Mercury Treasury";
  const several = all.filter((b) => b.type === a.type).length > 1;
  return several ? msg("{name}（{note}）", { name, note: a.id.slice(0, 4) }) : name;
}

export interface SyncStats extends SourceStats {
  voided_missing: number;
}

/**
 * The bad_source_date 警示's message: the 交易 by its account's name, payee, amount and the date as Mercury gave it.
 * Not Mercury's id, which the 警示 keeps as its ref: the AI 指令 reads the message (docs/usage.md, What is sent to the AI).
 */
async function badDateMessage(db: D1Database, t: SourceTxn): Promise<Message> {
  const account = await db.prepare("SELECT name FROM money_accounts WHERE id = ?").bind(t.account_id).first<string>("name");
  // A Treasury 交易's payee is the account's name: said once
  const which: Value[] = [...(account ? [kept(account)] : []), ...(t.payee_raw && t.payee_raw !== (account && said(account)) ? [t.payee_raw] : [])];
  return msg("Mercury 交易的日期「{date}」看不懂，沒有寫入：{txn}。需要調整同步程式。", { date: t.date, txn: listOf([...which, fmtMoney(t.amount_cents)]) });
}

/**
 * Records one Mercury 交易 in the ledger. The daily sync and the webhook both come here, so their checks are the same:
 * a date that does not parse is not written and raises a 警示; a 交易 already imported from another account is
 * skipped; one that is posted for the first time is handed to the 分類 engine (固定對應, then 規則), which reads
 * what Mercury sent from the row. `existing` is its row in the ledger (null: none yet), as sourceTxnsByExternalId
 * finds it.
 */
export async function recordMercuryTxn(
  db: D1Database,
  t: SourceTxn,
  existing: Txn | null,
  /** The 規則 and settings classification uses, loaded once for a whole run */
  ctx: ClassifyContext,
  opts: Omit<UpsertOpts, "existing"> = {},
): Promise<UpsertResult | { outcome: "bad_date" | "other_account"; id?: undefined }> {
  if (existing && existing.account_id !== t.account_id) return { outcome: "other_account" };
  if (!normalizeDay(t.date) || normalizeDay(t.date) !== t.date) {
    // Not written (it would put the 關帳 page and the reports out); the 警示 asks someone to look
    await eventHappened(db, "bad_source_date", t.external_id, await badDateMessage(db, t));
    return { outcome: "bad_date" };
  }
  const r = await upsertSourceTxn(db, t, { ...opts, existing });
  if (r.becamePosted) await classifyDeterministic(db, r.id, ctx);
  return r;
}

/**
 * The third sign assumption of mercury-source.ts, as the ledger sees it: one 警示 per Treasury 交易 whose amount does
 * not add up with the balances around it. It ends only when a later run reads that 交易 again and it agrees; a 交易
 * a run did not read (a daily run stops at the first page that changes nothing) keeps its 警示.
 */
const treasuryAmountMessage = (m: TreasuryTxn | null): Message | null =>
  m && msg("Treasury 交易 {date} {type} {amount} 的金額和前後餘額的差對不上（變動後餘額 {balance}）。帳上餘額可能會和 Mercury 不一致，需要調整同步程式的對應方式。", {
    date: m.canonicalDay, type: m.type, amount: m.amount, balance: m.balance,
  });

/** How many days after its last balance an account whose kind Mercury gives no list of is taken for gone (停用); a failure until then */
const NOT_LISTED_DAYS = 7;

/**
 * Syncs every account Mercury lists: src/sync/import.ts imports them, from the listings mercuryListing gives. The
 * accounts come from one read; when that fails (no token, or Mercury down) nothing else is read. `budget`: how many 交易
 * this run may write (the round gives what Stripe left of MAX_WRITES_PER_RUN, src/sync/round.ts).
 *
 * An account closed at Mercury is read once more if the ledger has it in use: what was moved out of it last came after
 * the last sync. What the ledger still waits for of an account it does not read (處理中 when it was closed) is asked for in
 * every run. One in use whose kind Mercury gives no list of is a failure that names it, until NOT_LISTED_DAYS after its last
 * balance.
 */
export async function syncMercury(db: D1Database, mercury: MercurySource, today = bizDate(), budget = MAX_WRITES_PER_RUN): Promise<SyncStats> {
  const askedAt = nowIso();
  const { accounts, notListed } = await mercury.accounts();
  const run: MercuryRun = { balanceAt: askedAt, voidedMissing: 0, amountChecks: new Map() };
  const { results: had } = await db
    .prepare("SELECT id, name, subtype, active, source_balance_at AS reported FROM money_accounts WHERE source = 'mercury' ORDER BY name")
    .all<{ id: string; name: string; subtype: SourceAccount["type"]; active: number; reported: string | null }>();
  const inUse = had.filter((b) => b.active);
  const toRead = accounts.filter((a) => !a.closed || inUse.some((b) => b.id === ledgerId(a.id)));
  const missing = inUse.filter((b) => notListed.includes(b.subtype) && b.reported && bizDate(b.reported) > addDays(bizDate(askedAt), -NOT_LISTED_DAYS));
  const notRead = had.filter((b) => !toRead.some((a) => ledgerId(a.id) === b.id));
  const imported = await importAccounts<MercuryEntry, Position>(db, "mercury", [
    ...toRead.map((a) => {
      const name = accountName(a, toRead);
      return {
        unread: (error: Value) => msg("讀 {account} 的交易時，{error}", { account: name || msg("銀行帳戶"), error }),
        closed: a.closed,
        open: async () => mercuryListing(db, mercury, a, name, run),
      };
    }),
    ...missing.map((b) => ({
      unread: (error: Value) => msg("讀 {account} 時，{error}", { account: kept(b.name), error }),
      open: async () => { throw new Failure("Mercury 沒有列出這種帳戶"); },
    })),
  ], {
    today, budget, askedAt,
    notRead: notRead.map((b) => ({
      unread: (error: Value) => msg("讀 {account} 的交易時，{error}", { account: kept(b.name), error }),
      txns: mercuryTxns(db, mercury, b, run),
    })),
  });
  await conditionChecked(db, "treasury_amount_check", run.amountChecks);
  return importReport(imported, { ...imported.stats, voided_missing: run.voidedMissing });
}

/** What one run of the sync shares between its accounts */
interface MercuryRun {
  /** When Mercury was asked for the accounts' balances */
  balanceAt: string;
  /** Pending 交易 Mercury no longer has, voided */
  voidedMissing: number;
  /** Each Treasury 交易 whose amount the run checked: a 警示 message if it does not add up, null if it does */
  amountChecks: Map<string, Message | null>;
}

/** The 交易 of a Mercury account, as the import records them. */
function mercuryTxns(db: D1Database, mercury: MercurySource, account: LedgerAccount, run: MercuryRun): AccountTxns<MercuryEntry> {
  const treasury = account.subtype === "treasury";
  return {
    externalIds: (e) => [e.txn.external_id],
    async record(e, known, { ctx, ...at }) {
      const existing = known.get(e.txn.external_id) ?? null;
      if (treasury && e.txn.amount_cents === 0 && !existing) return []; // a Treasury record of 0 does not change the books
      return [(await recordMercuryTxn(db, ledgerTxn(e, account), existing, ctx, at)).outcome];
    },
    // Treasury has no pending 交易
    ...(treasury ? {} : { unlisted: (seen) => unlistedTxns(db, mercury, account.id, seen, () => run.voidedMissing++) }),
  };
}

/** A Mercury account's listing, as the import reads it. */
function mercuryListing(db: D1Database, mercury: MercurySource, a: SourceAccount, name: Value, run: MercuryRun): AccountListing<MercuryEntry, Position> {
  const account: LedgerAccount = { id: ledgerId(a.id), subtype: a.type };
  return {
    ...mercuryTxns(db, mercury, account, run),
    account: { ...account, name, source: "mercury", external_id: a.id, opening_date: bizDate(a.createdAt), balance_cents: a.balanceCents, balance_at: run.balanceAt },
    // From 7 days before the last sync; an account never read to the end, from HISTORY_LOOKBACK_DAYS before it was opened
    first: (row) => startAt(row.last_synced_at ? addDays(bizDate(row.last_synced_at), -7) : addDays(row.opening_date, -HISTORY_LOOKBACK_DAYS)),
    async page(at) {
      const page = await mercury.page(a, at);
      for (const c of page.amountCheck ?? []) run.amountChecks.set(c.external_id, treasuryAmountMessage(c.mismatch));
      return page;
    },
    newestFirst: a.type === "treasury",
  };
}

/** How many 交易 of an account one run asks for one by one, at most */
const MAX_ASKED = 50;

/**
 * The account's 交易 the listing did not show, asked for one by one, the oldest first: those still pending, and those whose
 * change a closed month kept out (the locked_change 警示 is open) once their month is open again. Only Mercury having no
 * such 交易 (404), or saying it was cancelled or failed, voids a pending one.
 */
async function* unlistedTxns(db: D1Database, mercury: MercurySource, accountId: string, seen: ReadonlySet<string>, voided: () => void): AsyncGenerator<MercuryEntry> {
  const keptOut = (await openAlerts(db, { kinds: ["locked_change"], limit: 1000 })).map((a) => a.ref);
  const { results: waiting } = await db
    .prepare(
      `SELECT * FROM transactions WHERE account_id = ? AND source = 'mercury'
         AND (status = 'pending' OR (id IN (SELECT value FROM json_each(?)) AND ${openPeriodSql()})) ORDER BY txn_date, id`,
    )
    .bind(accountId, JSON.stringify(keptOut))
    .all<Txn>();
  for (const p of waiting.filter((t) => !seen.has(t.external_id!)).slice(0, MAX_ASKED)) {
    let e: MercuryEntry | null;
    try {
      e = await mercury.txn(p.external_id!);
    } catch (cause) {
      // Named by what the owner knows of it, not by Mercury's id: the 警示 reaches the AI 指令
      const txn = listOf([p.payee_raw, fmtMoney(p.amount_cents), p.txn_date].filter((x) => x !== null));
      throw new Failure(msg(p.status === "pending" ? "處理中的一筆（{txn}）讀不到：{error}" : "Mercury 改過的一筆（{txn}）讀不到：{error}", { txn, error: saidBy(cause) }), { cause });
    }
    if (e) yield e;
    else if (p.status === "pending" && (await voidMissingSourceTxn(db, p.id))) voided();
  }
}

/**
 * The webhook's part: reads one 交易 as it is now and records it. One of an account the ledger does not have yet (newly
 * opened), or of Treasury, is left to the daily sync. The latest record is read every time, so repeated or out-of-order
 * events do no harm. Answers what became of it: `ingested` only when something was written.
 */
export async function ingestMercuryTxnById(db: D1Database, mercury: MercurySource, txnId: string, today = bizDate()): Promise<WebhookOutcome> {
  const e = await mercury.txn(txnId);
  if (!e) return "not_found";
  const account = e.accountId
    ? await db.prepare("SELECT id, subtype FROM money_accounts WHERE id = ? AND source = 'mercury' AND kind = 'bank'").bind(ledgerId(e.accountId)).first<LedgerAccount>()
    : null;
  if (!account || account.subtype === "treasury") return "unknown_account";
  const existing = (await sourceTxnsByExternalId(db, "mercury", [e.txn.external_id])).get(e.txn.external_id) ?? null;
  const r = await recordMercuryTxn(db, ledgerTxn(e, account), existing, await loadContext(db), { today });
  return eventOutcome([r.outcome]);
}
