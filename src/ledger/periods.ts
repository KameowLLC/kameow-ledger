// 關帳 (period_locks): the only place that reads or writes it. How a month is computed, which months are closed and
// which are not, the one answer to "can this month be closed on this day" (for one month, checkClose, or for the whole
// board, closeBoard), closing and reopening, and the
// period_unclosed 警示 for a month that should be closed by now. Once a month is closed its 已入帳 交易 do not change;
// a correction is an adjustment.
import { msg, say, toSay, type Said } from "../i18n";
import { CHANGED_SQL, auditEntry } from "../lib/audit";
import { conditionEnded, conditionHoldsOnlyFor } from "../alerts";
import { UNCATEGORIZED } from "../category-roles";
import { LedgerError } from "../lib/errors";
import { textField } from "../lib/form";
import { bizDate, fmtMoney, nowIso, periodOf, shiftPeriod } from "../lib/util";
import { ownTxnSql } from "./readings";
import { bookBalances, type BalanceRow } from "./reconcile";

/** SQL：日期欄位所屬的月份（YYYY-MM），和 periodOf() 一樣 */
export const periodSql = (col = "txn_date") => `substr(${col}, 1, 7)`;
/** SQL 條件：日期欄位的月份還沒關帳 */
export const openPeriodSql = (col = "txn_date") => `${periodSql(col)} NOT IN (SELECT period FROM period_locks)`;
/** SQL 運算式：日期欄位的月份已關帳時是 1 */
export const lockedFlagSql = (col = "txn_date") => `EXISTS (SELECT 1 FROM period_locks WHERE period = ${periodSql(col)})`;

export async function isLocked(db: D1Database, period: string): Promise<boolean> {
  return !!(await db.prepare("SELECT 1 FROM period_locks WHERE period = ?").bind(period).first());
}

/** 所有已關帳的月份。一次要檢查很多筆時（例如同步）先載入，不用每筆查一次。 */
export async function lockedPeriods(db: D1Database): Promise<Set<string>> {
  const { results } = await db.prepare("SELECT period FROM period_locks").all<{ period: string }>();
  return new Set(results.map((r) => r.period));
}

/** 範圍內的每個月份（YYYY-MM），from 和 to 是日期。 */
export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  const end = periodOf(to);
  for (let p = periodOf(from); p <= end && out.length < 1200; p = shiftPeriod(p, 1)) out.push(p);
  return out;
}

/** 範圍內還沒關帳的月份。空的就表示整段都關了，數字不會再變。 */
export const openMonthsIn = (locked: Set<string>, from: string, to: string) => monthsBetween(from, to).filter((p) => !locked.has(p));

/**
 * A refusal because a month is closed: the one the owner can lift, by reopening the month on the 關帳 page. `what` is a
 * sentence on what cannot be done (不能修改).
 */
export class ClosedMonthError extends LedgerError {
  constructor(public period: string, what: Said) {
    super(msg("{period} 已關帳，{what}", { period, what: toSay(what) }), 409);
  }
}
export const lockedError = (period: string, what: Said): LedgerError => new ClosedMonthError(period, what);

/** Refused (409) when the month `date` is in is closed. */
export async function assertOpen(db: D1Database, date: string, what: Said): Promise<void> {
  const p = periodOf(date);
  if (await isLocked(db, p)) throw lockedError(p, what);
}

export interface PeriodRow {
  period: string;
  /** 已入帳交易筆數 */
  n: number;
  /** 待確認或待分類的筆數 */
  open: number;
  locked_at: string | null;
}

/** The month has ended on this day, so it can be closed: from the 1st of the next month on. */
export const periodEnded = (period: string, today: string) => period < periodOf(today);

/**
 * SQL: an open item is a 已入帳 交易 still 待確認 or 待分類. Neither of a 調整's two rows is one, whatever it is filed under:
 * they are confirmed when written, and only another 調整 of their 交易 changes where it is filed.
 */
const NEEDS_REVIEW = "review_status = 'needs_review'";
const IS_UNCATEGORIZED = `(category_code = '${UNCATEGORIZED}' AND ${ownTxnSql("transactions")})`;
/**
 * SQL: per month (column `period`), its 已入帳 交易 (`n`) and their open items: 待確認 (`review`), 待分類
 * (`uncategorized`) and either (`open`, a 交易 that is both counts once). The one definition of open items.
 */
const MONTH_ITEMS_SQL = `SELECT ${periodSql()} AS period, COUNT(*) AS n, SUM(${NEEDS_REVIEW}) AS review, SUM(${IS_UNCATEGORIZED}) AS uncategorized,
  SUM(${NEEDS_REVIEW} OR ${IS_UNCATEGORIZED}) AS open FROM transactions WHERE status = 'posted' GROUP BY 1`;

/** SQL: the months that have 已入帳 交易 and are not closed, one row each (column `period`). The one definition of an unclosed month. */
const UNCLOSED_MONTHS_SQL = `SELECT DISTINCT ${periodSql()} AS period FROM transactions WHERE status = 'posted' AND ${openPeriodSql()}`;

/** The months with 已入帳 交易 that are not closed, oldest first; from and to (YYYY-MM, both included) narrow it. */
export async function unclosedPeriods(db: D1Database, range: { from?: string; to?: string } = {}): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT period FROM (${UNCLOSED_MONTHS_SQL}) WHERE period BETWEEN ? AND ? ORDER BY period`)
    .bind(range.from ?? "0000-01", range.to ?? "9999-12")
    .all<{ period: string }>();
  return results.map((r) => r.period);
}

/** A month still open on this day of the next month, or later, gets the period_unclosed 警示. */
const CLOSE_REMIND_DAY = 15;

/**
 * The period_unclosed 警示 hold for exactly the months that should be closed by today and are not: the unclosed months
 * before last month, and last month too from the 15th on. Returns how many there are.
 */
export async function checkUnclosedPeriods(db: D1Database, today: string): Promise<number> {
  const lastMonth = shiftPeriod(periodOf(today), -1);
  const through = Number(today.slice(8, 10)) >= CLOSE_REMIND_DAY ? lastMonth : shiftPeriod(lastMonth, -1);
  const months = await unclosedPeriods(db, { to: through });
  await conditionHoldsOnlyFor(db, "period_unclosed", new Map(months.map((period) => [period, msg("{period} 還沒關帳。關帳後數字才不會再變，報稅前要把整年關完。", { period })])));
  return months.length;
}

/** Every month that has 已入帳 交易 or is closed, newest first, with its 待確認 and 待分類 counts. */
async function periodRows(db: D1Database): Promise<(PeriodRow & { review: number; uncategorized: number })[]> {
  const { results } = await db
    .prepare(
      `SELECT p.period, COALESCE(s.n, 0) AS n, COALESCE(s.open, 0) AS open, COALESCE(s.review, 0) AS review,
         COALESCE(s.uncategorized, 0) AS uncategorized, l.locked_at FROM
         (${UNCLOSED_MONTHS_SQL} UNION SELECT period FROM period_locks) p
         LEFT JOIN (${MONTH_ITEMS_SQL}) s ON s.period = p.period
         LEFT JOIN period_locks l ON l.period = p.period
       ORDER BY p.period DESC`,
    )
    .all<PeriodRow & { review: number; uncategorized: number }>();
  return results;
}

/** Every month that has 已入帳 交易 or is closed, newest first. */
export async function listPeriods(db: D1Database): Promise<PeriodRow[]> {
  return (await periodRows(db)).map(({ review: _r, uncategorized: _u, ...row }) => row);
}

/** A month key is a real YYYY-MM */
const isPeriod = (period: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(period);
const MALFORMED_PERIOD = msg("月份格式不對");

export interface CloseCheck {
  ok: boolean;
  /** Every reason the month cannot be closed, in the language of now: its own, then the accounts'. What a refused 關帳 lists. */
  problems: string[];
  /** The month's own: 待確認, 待分類, 這個月還沒結束, a balance from before it was over, 月份格式不對 */
  month: string[];
  /**
   * The accounts': a balance that disagrees with the bank, or cannot be compared yet. They belong to the accounts, so every
   * month checked on the same day has the same ones (a malformed month stops at its own problem and has none).
   */
  accounts: string[];
}

/**
 * A month's own problems (a real YYYY-MM) on this day, from its open items and the accounts' balances: 待確認, 待分類,
 * 這個月還沒結束, and an account that agrees with a balance the bank reported before the month was over, which says
 * nothing of the days after it.
 */
function monthProblems(period: string, items: { review: number; uncategorized: number } | null | undefined, balances: BalanceRow[], today: string): string[] {
  const month: string[] = [];
  if (items?.review) month.push(say("還有 {n} 筆待確認的交易", { n: items.review }));
  if (items?.uncategorized) month.push(say("還有 {n} 筆待分類的交易", { n: items.uncategorized }));
  if (!periodEnded(period, today)) return [...month, say("這個月還沒結束")];
  for (const b of balances) {
    const reported = b.source_balance_at && bizDate(b.source_balance_at);
    if (b.result === "matched" && reported && !periodEnded(period, reported)) month.push(say("{account} 的銀行餘額是 {date} 的，這個月結束後還沒同步過", { account: b.name, date: reported }));
  }
  return month;
}

/**
 * The accounts' problems from their current balances: one that disagrees with the bank, or cannot be compared yet (the
 * bank reported none, or its 交易 are not all read: what was read can add up to the balance by chance, with older 交易
 * still missing). The one definition of "an account stops a 關帳" (docs/adr/0004).
 */
function accountProblems(balances: BalanceRow[]): string[] {
  const accounts: string[] = [];
  for (const b of balances) {
    if (b.result === "no_balance") accounts.push(say("{account} 還沒有銀行餘額", { account: b.name }));
    if (b.result === "unread") accounts.push(say("{account} 的交易還沒讀完，餘額還不能核對", { account: b.name }));
    if (b.result === "mismatched") {
      const says = { account: b.name, book: fmtMoney(b.book_cents), bank: fmtMoney(b.source_cents!) };
      accounts.push(b.source_balance_at
        ? say("{account} 的帳上餘額和銀行不一致：帳上 {book}，銀行 {bank}（銀行餘額日期 {date}）", { ...says, date: bizDate(b.source_balance_at) })
        : say("{account} 的帳上餘額和銀行不一致：帳上 {book}，銀行 {bank}", says));
    }
  }
  return accounts;
}

function closeCheck(month: string[], accounts: string[]): CloseCheck {
  const problems = [...month, ...accounts];
  return { ok: problems.length === 0, problems, month, accounts };
}

const malformedCheck = (): CloseCheck => closeCheck([say(MALFORMED_PERIOD)], []);

/**
 * Can this month be closed on this day, and if not, why. It can when none of its 已入帳 交易 is 待確認 or 待分類, every
 * account 餘額核對 covers agrees with the bank now (the current 帳上餘額 against the bank's latest reported balance, not
 * the last stored 餘額核對: docs/adr/0004), and the month has ended, before that balance was reported. A month that is not a real YYYY-MM (a 交易 date
 * stored malformed) can never be closed. The 關帳 page, lockPeriod and the check route all read this answer.
 */
export async function checkClose(db: D1Database, period: string, today: string): Promise<CloseCheck> {
  if (!isPeriod(period)) return malformedCheck();
  const [items, balances] = await Promise.all([
    db.prepare(`SELECT review, uncategorized FROM (${MONTH_ITEMS_SQL}) WHERE period = ?`).bind(period).first<{ review: number; uncategorized: number }>(),
    bookBalances(db),
  ]);
  return closeCheck(monthProblems(period, items, balances, today), accountProblems(balances));
}

/** A month on the close board: 進行中 (not ended), 可以關帳, 未關帳 (ended, but the check refuses it), 已關帳 */
export type MonthState = "in_progress" | "closable" | "unclosed" | "closed";

export interface BoardMonth extends PeriodRow {
  state: MonthState;
  /** The month's close check on the day, the answer checkClose gives; null for a closed month */
  check: CloseCheck | null;
}

export interface CloseBoard {
  /** The accounts' problems, the same in every month's check: what to show once. Empty while no month's check has them (every month closed, say) */
  accounts: string[];
  /** Every month that has 已入帳 交易 or is closed, newest first (as listPeriods) */
  months: BoardMonth[];
  /** The months that can be closed on the day, oldest first */
  closable: string[];
}

/**
 * The whole 關帳 board for a day: the accounts' problems, every month with its state and its close check, and the
 * months that can be closed. Each month's check is the one checkClose gives, from one read of the balances and of the
 * months' open items. The 關帳 page and the 總覽 read this.
 */
export async function closeBoard(db: D1Database, today: string): Promise<CloseBoard> {
  const [rows, balances] = await Promise.all([periodRows(db), bookBalances(db)]);
  const accounts = accountProblems(balances);
  const months = rows.map(({ review, uncategorized, ...row }): BoardMonth => {
    if (row.locked_at) return { ...row, state: "closed", check: null };
    const check = isPeriod(row.period) ? closeCheck(monthProblems(row.period, { review, uncategorized }, balances, today), accounts) : malformedCheck();
    return { ...row, state: !periodEnded(row.period, today) ? "in_progress" : check.ok ? "closable" : "unclosed", check };
  });
  const closable = months.filter((m) => m.state === "closable").map((m) => m.period).sort();
  // The accounts' problems stand in the way of a month only while one is checked: with every month closed (or none to
  // close), nothing waits on them here
  return { accounts: months.some((m) => m.check?.accounts.length) ? accounts : [], months, closable };
}

/**
 * Closes the month if checkClose allows it on this day, and ends its period_unclosed 警示. A month already closed is
 * ok. justLocked says this call closed it. `owes`: what closing it leaves to do, as one statement for the batch that
 * closes it, so that both are written or neither (it runs under CHANGED_SQL: src/lib/audit.ts).
 */
export async function lockPeriod(db: D1Database, period: string, today: string, owes?: D1PreparedStatement): Promise<CloseCheck & { justLocked: boolean }> {
  if (!isPeriod(period)) throw new LedgerError(MALFORMED_PERIOD);
  if (await isLocked(db, period)) return { ok: true, problems: [], month: [], accounts: [], justLocked: false };
  const check = await checkClose(db, period, today);
  if (!check.ok) return { ...check, justLocked: false };
  const [closed] = await db.batch([
    // The check found no open item; a 交易 that came in since leaves the month open
    db
      .prepare(
        `INSERT INTO period_locks (period, locked_at) SELECT ?1, ?2
         WHERE NOT EXISTS (SELECT 1 FROM (${MONTH_ITEMS_SQL}) WHERE period = ?1 AND open > 0) ON CONFLICT (period) DO NOTHING`,
      )
      .bind(period, nowIso()),
    auditEntry(db, { actor: "user", action: "lock", entity: "period", id: period }, { sql: CHANGED_SQL, binds: [] }),
    ...(owes ? [owes] : []),
  ]);
  // Closed by another request meanwhile, or no longer closable: judged again
  if (!closed.meta.changes) return lockPeriod(db, period, today, owes);
  await conditionEnded(db, "period_unclosed", period);
  return { ...check, justLocked: true };
}

/** Why a closed month is reopened, which 紀錄 keeps. */
export const UNLOCK_REASON = textField("解除原因", 300, { required: true });

/**
 * Reopens a closed month. It owes no archive files any more (archive_not_stored); if it should be closed by today, its
 * period_unclosed 警示 is back at once.
 */
export async function unlockPeriod(db: D1Database, period: string, reason: string, today: string): Promise<void> {
  const why = UNLOCK_REASON.read(reason);
  if (!(await isLocked(db, period))) return;
  await db.batch([
    db.prepare("DELETE FROM period_locks WHERE period = ?").bind(period),
    auditEntry(db, { actor: "user", action: "unlock", entity: "period", id: period, after: { reason: why } }),
  ]);
  await conditionEnded(db, "archive_not_stored", period);
  await checkUnclosedPeriods(db, today);
}
