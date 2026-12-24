// The Mercury sync: what the ledger does with what Mercury lists (bank accounts, the credit card, Treasury). It runs
// every day, and a first import too long for one run goes on in the next. Reading Mercury (paths, paging, signs) is
// src/sync/mercury-source.ts; this file keeps the ledger's part: the accounts, how far back to read, the write budget,
// where an import cut short goes on, and recording each 交易 (recordMercuryTxn, through src/ledger/write.ts).
import { classifyDeterministic, loadContext, type ClassifyContext } from "../classify/engine";
import { lockedPeriods } from "../ledger/periods";
import { sourceTxnsByExternalId, upsertSourceTxn, voidMissingSourceTxn, type SourceTxn, type Txn, type UpsertOpts, type UpsertResult } from "../ledger/write";
import { conditionChecked, eventHappened } from "../alerts";
import { addDays, bizDate, fmtMoney, normalizeDay, nowIso } from "../lib/util";
import { startAt, type MercuryEntry, type MercurySource, type Position, type SourceAccount, type TreasuryTxn } from "./mercury-source";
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
 * One read of Mercury. A failure says what was being read, in the ledger's names: the error becomes the sync's 警示,
 * which the AI 指令 reads, so it never carries Mercury's ids (docs/usage.md, What is sent to the AI).
 */
async function reading<T>(what: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (e) {
    throw new Error(`讀${what}時，${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
}

/** What the ledger calls a Mercury account: a bank account by Mercury's name; the card and Treasury, which it does not name, here. */
function accountName(a: SourceAccount, all: SourceAccount[]): string {
  if (a.type === "deposit") return a.name ?? "";
  const several = all.filter((b) => b.type === a.type).length > 1;
  return `${a.type === "credit" ? "Mercury 信用卡" : "Mercury Treasury"}${several ? `（${a.id.slice(0, 4)}）` : ""}`;
}

export interface SyncStats extends SourceStats {
  voided_missing: number;
}

/**
 * The bad_source_date 警示's message: the 交易 by its account's name, payee, amount and the date as Mercury gave it.
 * Not Mercury's id, which the 警示 keeps as its ref: the AI 指令 reads the message (docs/usage.md, What is sent to the AI).
 */
async function badDateMessage(db: D1Database, t: SourceTxn): Promise<string> {
  const account = await db.prepare("SELECT name FROM money_accounts WHERE id = ?").bind(t.account_id).first<string>("name");
  // A Treasury 交易's payee is the account's name: said once
  const which = [...new Set([account, t.payee_raw])].filter(Boolean).join("，");
  return `Mercury 交易的日期「${t.date}」看不懂，沒有寫入：${which}，${fmtMoney(t.amount_cents)}。需要調整同步程式。`;
}

/** What became of a Mercury 交易 recorded in the ledger. bad_date and other_account say why it was not written. */
export type RecordOutcome = UpsertResult["outcome"] | "bad_date" | "other_account";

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
function treasuryAmountMessage(m: TreasuryTxn | null): string | null {
  return m
    ? `Treasury 交易 ${m.canonicalDay} ${m.type} ${m.amount} 的金額和前後餘額的差對不上（變動後餘額 ${m.balance}）。帳上餘額可能會和 Mercury 不一致，需要調整同步程式的對應方式。`
    : null;
}

/** `budget`: how many 交易 this run may write (the round gives what Stripe left of MAX_WRITES_PER_RUN, src/sync/round.ts). */
export async function syncMercury(db: D1Database, mercury: MercurySource, today = bizDate(), budget = MAX_WRITES_PER_RUN): Promise<SyncStats> {
  const stats: SyncStats = { accounts: 0, seen: 0, inserted: 0, updated: 0, blocked: 0, voided_missing: 0, more: false, pending_accounts: 0 };
  const now = nowIso();

  // 1. Accounts: created when first seen, opened on the day Mercury opened them with an opening balance of 0 (every
  //    交易 from then on is imported). The balance Mercury reports now is kept for the balance check.
  // The first read: a failure here (no token, or Mercury down) needs no account named
  const accounts = await mercury.accounts();
  for (const a of accounts) {
    await db
      .prepare(
        `INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_balance_cents, opening_date, source_balance_cents, source_balance_at)
         VALUES (?, ?, 'bank', ?, 'mercury', ?, 0, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, subtype = excluded.subtype, source_balance_cents = excluded.source_balance_cents, source_balance_at = excluded.source_balance_at`,
      )
      .bind(ledgerId(a.id), accountName(a, accounts), a.type, a.id, bizDate(a.createdAt), a.balanceCents, now)
      .run();
  }
  stats.accounts = accounts.length;

  const ctx = await loadContext(db);
  const locked = await lockedPeriods(db);

  const record = async (e: MercuryEntry, account: LedgerAccount, existing: Txn | null) => {
    const r = await recordMercuryTxn(db, ledgerTxn(e, account), existing, ctx, { today, locked });
    if (r.outcome === "inserted") stats.inserted++;
    if (r.outcome === "updated") stats.updated++;
    if (r.outcome === "blocked") stats.blocked++;
    if (r.outcome === "inserted" || r.outcome === "updated") budget--;
    return r.outcome;
  };

  // 2. Each account's 交易, page by page, until its listing ends or this run's writes are spent.
  for (const a of accounts) {
    const account: LedgerAccount = { id: ledgerId(a.id), subtype: a.type };
    const name = accountName(a, accounts) || "銀行帳戶";
    const treasury = a.type === "treasury";
    const row = await db
      .prepare("SELECT opening_date, last_synced_at, sync_position FROM money_accounts WHERE id = ?")
      .bind(account.id)
      .first<{ opening_date: string; last_synced_at: string | null; sync_position: string | null }>();
    // From 7 days before the last sync; an account never synced from HISTORY_LOOKBACK_DAYS before it was opened. An
    // import cut short goes on where it stopped.
    const saved = row?.sync_position ? (JSON.parse(row.sync_position) as Position) : null;
    let at = saved ?? startAt(row?.last_synced_at ? addDays(bizDate(row.last_synced_at), -7) : addDays(row!.opening_date, -HISTORY_LOOKBACK_DAYS));
    const seen = new Set<string>();
    /** Each Treasury 交易 whose amount this run checked: a 警示 message if it does not add up, null if it does. */
    const amountChecks = new Map<string, string | null>();
    let finished = false;

    while (budget > 0) {
      const page = await reading(` ${name} 的交易`, () => mercury.page(a, at));
      const known = await sourceTxnsByExternalId(db, "mercury", page.entries.map((e) => e.txn.external_id));
      let changed = 0;
      for (const e of page.entries) {
        seen.add(e.txn.external_id);
        stats.seen++;
        const existing = known.get(e.txn.external_id) ?? null;
        if (treasury && e.txn.amount_cents === 0 && !existing) continue; // a Treasury record of 0 does not change the books
        if ((await record(e, account, existing)) !== "unchanged") changed++;
      }
      for (const c of page.amountCheck ?? []) amountChecks.set(c.external_id, treasuryAmountMessage(c.mismatch));
      // Treasury lists the newest first: once a page changes nothing, the rest is older and in the ledger already. An
      // import cut short reads on to the oldest.
      if (!page.next || (treasury && !saved && changed === 0)) {
        finished = true;
        break;
      }
      at = page.next;
    }

    if (treasury) await conditionChecked(db, "treasury_amount_check", amountChecks);
    if (!finished) {
      // This run's writes are spent: the next run goes on from here.
      await db.prepare("UPDATE money_accounts SET sync_position = ? WHERE id = ?").bind(JSON.stringify(at), account.id).run();
      stats.more = true;
      stats.pending_accounts++;
      continue;
    }

    // Pending 交易 this run's listing did not show are asked for one by one. Only Mercury having no such 交易 (404),
    // or saying it was cancelled or failed, voids one.
    if (!treasury) {
      const { results: pending } = await db
        .prepare("SELECT * FROM transactions WHERE account_id = ? AND source = 'mercury' AND status = 'pending' LIMIT 50")
        .bind(account.id)
        .all<Txn>();
      for (const p of pending) {
        if (seen.has(p.external_id!)) continue;
        const e = await reading(` ${name} 處理中的一筆交易（${[p.payee_raw, fmtMoney(p.amount_cents), p.txn_date].filter(Boolean).join("，")}）`, () => mercury.txn(p.external_id!));
        if (!e) {
          if (await voidMissingSourceTxn(db, p.id)) stats.voided_missing++;
        } else {
          await record(e, account, p);
        }
      }
    }
    await db.prepare("UPDATE money_accounts SET last_synced_at = ?, sync_position = NULL WHERE id = ?").bind(now, account.id).run();
  }
  return stats;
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
  return r.outcome === "inserted" || r.outcome === "updated" ? "ingested" : r.outcome;
}
