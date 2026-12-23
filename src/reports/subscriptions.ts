// The recurring charges, worked out from the 交易 with nothing to maintain or mark done:
// - the 訂閱 list: each monthly charge still coming, and their monthly total;
// - 週期性扣款檢查: what changed among them lately: a new amount, a new charge, one that stopped, one charged twice.
// Both read one history of each payee's expenses. The findings are the program's, in cents; the AI 指令 reads them through
// src/ai-view.ts, which turns them into dollars (hard rules 5 and 9).
import { daysUntil } from "../deadlines";
import { effectiveCategorySql } from "../ledger/write";
import { addDays } from "../lib/util";

/** One expense of a payee: a posted 交易's money out. */
export interface Charge {
  /** The 交易's id */
  id: string;
  date: string;
  /** Positive: what was paid */
  cents: number;
  account_id: string;
  /** The account's name */
  account: string;
}

export interface PayeeHistory {
  payee: string;
  name: string;
  /** The 會計科目 of the latest charge */
  category_code: string;
  /** Its charges, oldest first */
  charges: Charge[];
  /** The median of the days between two charges in a row; null for a single charge */
  median_gap_days: number | null;
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

const gapsOf = (cs: Charge[]) => cs.slice(1).map((c, i) => daysUntil(c.date, cs[i].date));

/**
 * The posted expenses of the last 13 months, by payee, the payees charged most recently first (at most 500). Each 交易
 * counts once, under its effective 分類: a 調整's own rows are not charges. Internal transfers and 股東往來 are not
 * expenses.
 */
export async function payeeHistory(db: D1Database, today: string): Promise<PayeeHistory[]> {
  const { results } = await db
    .prepare(
      `WITH spend AS (
         SELECT t.id, t.payee_norm, t.payee_raw, t.txn_date, -t.amount_cents AS cents, t.account_id, ${effectiveCategorySql("t")} AS code
         FROM transactions t
         WHERE t.status = 'posted' AND t.amount_cents < 0 AND t.txn_date BETWEEN ? AND ? AND t.adjusts_txn_id IS NULL
           AND t.payee_norm IS NOT NULL AND t.payee_norm != ''
       ),
       expense AS (SELECT s.* FROM spend s JOIN categories c ON c.code = s.code WHERE c.kind NOT IN ('transfer', 'equity')),
       payees AS (
         SELECT payee_norm, MAX(payee_raw) AS name, ROW_NUMBER() OVER (ORDER BY MAX(txn_date) DESC, payee_norm) AS n
         FROM expense GROUP BY payee_norm ORDER BY n LIMIT 500
       )
       SELECT e.id, e.payee_norm AS payee, p.name, e.txn_date AS date, e.cents, e.code, e.account_id, a.name AS account
       FROM expense e JOIN payees p ON p.payee_norm = e.payee_norm JOIN money_accounts a ON a.id = e.account_id
       ORDER BY p.n, e.txn_date, e.id`,
    )
    .bind(addDays(today, -400), today)
    .all<Charge & { payee: string; name: string; code: string }>();
  const byPayee = new Map<string, { name: string; rows: typeof results }>();
  for (const r of results) {
    const p = byPayee.get(r.payee) ?? { name: r.name, rows: [] };
    p.rows.push(r);
    byPayee.set(r.payee, p);
  }
  return [...byPayee].map(([payee, { name, rows }]) => {
    const charges = rows.map(({ id, date, cents, account_id, account }) => ({ id, date, cents, account_id, account }));
    return { payee, name, category_code: rows[rows.length - 1].code, charges, median_gap_days: median(gapsOf(charges)) };
  });
}

/** About a month between charges. */
const monthlyGap = (days: number | null): days is number => days != null && days >= 25 && days <= 35;
/** A payee charged about once a month. */
export const isMonthly = (h: PayeeHistory) => monthlyGap(h.median_gap_days);

export interface Subscription {
  payee: string;
  name: string;
  category_code: string;
  count: number;
  last_date: string;
  last_cents: number;
  /** Only when the charge before the latest was of another amount */
  prev_cents: number | null;
}

const MIN_CHARGES = 3;
const ACTIVE_DAYS = 45;

/**
 * The 訂閱 list: payees charged monthly, 3 times or more in 13 months, the latest within 45 days; the largest first.
 * monthly_cents adds up each one's latest charge.
 */
export async function listSubscriptions(db: D1Database, today: string): Promise<{ items: Subscription[]; monthly_cents: number }> {
  const items = (await payeeHistory(db, today))
    .filter((h) => h.charges.length >= MIN_CHARGES && isMonthly(h) && daysUntil(today, h.charges[h.charges.length - 1].date) <= ACTIVE_DAYS)
    .map((h) => {
      const last = h.charges[h.charges.length - 1];
      const prev = h.charges[h.charges.length - 2];
      return { payee: h.payee, name: h.name, category_code: h.category_code, count: h.charges.length, last_date: last.date, last_cents: last.cents, prev_cents: prev.cents !== last.cents ? prev.cents : null };
    })
    .sort((a, b) => b.last_cents - a.last_cents);
  return { items, monthly_cents: items.reduce((s, x) => s + x.last_cents, 0) };
}

// ---- 週期性扣款檢查 ----

/** The check reports what happened in the last 90 days; the 13 months of history give each charge its rhythm. */
export const RECENT_DAYS = 90;
/** A charge up to this many days past its expected date is late, not stopped. */
export const LATE_DAYS = 7;
/** Two charges of a payee less than this many days apart fall in one monthly period. */
export const PERIOD_DAYS = 15;

/**
 * A 週期性扣款: one payee's charges on one account, about a month apart (by the median gap), three or more, or two of
 * the same amount (two lunches a month apart are not one). `gap` is that median.
 */
interface Recurring {
  h: PayeeHistory;
  account_id: string;
  account: string;
  charges: Charge[];
  gap: number;
}

function recurringOf(h: PayeeHistory): Recurring[] {
  const byAccount = new Map<string, Charge[]>();
  for (const c of h.charges) byAccount.set(c.account_id, [...(byAccount.get(c.account_id) ?? []), c]);
  return [...byAccount.values()].flatMap((charges) => {
    const gap = median(gapsOf(charges));
    const steady = charges.length >= 3 || (charges.length === 2 && charges[0].cents === charges[1].cents);
    return monthlyGap(gap) && steady ? [{ h, account_id: charges[0].account_id, account: charges[0].account, charges, gap }] : [];
  });
}

/** Who a finding is about. */
interface Finding {
  payee: string;
  name: string;
  category_code: string;
}
const about = (h: PayeeHistory): Finding => ({ payee: h.payee, name: h.name, category_code: h.category_code });

/** Its amount changed: from `from_cents` to `to_cents`, since the charge `since`, charged at it `charges_since` times. */
export interface AmountChange extends Finding {
  account: string;
  from_cents: number;
  to_cents: number;
  since: Charge;
  charges_since: number;
}
/** It started lately, `first`; charged `count` times, the latest `last_cents`. */
export interface NewCharge extends Finding {
  account: string;
  first: Charge;
  count: number;
  last_cents: number;
}
/** Its next charge was `expected` and has not come, `days_late` days on. */
export interface StoppedCharge extends Finding {
  account: string;
  last: Charge;
  expected: string;
  days_late: number;
}
/** Charged twice in one period: the same amount on one account, or on two accounts. */
export interface DuplicateCharge extends Finding {
  same_account: boolean;
  charges: [Charge, Charge];
}

export interface RecurringCheck {
  /** How many 週期性扣款 the 13 months hold */
  checked: number;
  amount_changes: AmountChange[];
  new: NewCharge[];
  stopped: StoppedCharge[];
  duplicates: DuplicateCharge[];
}

/**
 * Its latest change of amount, when it came on or after `from` and the amount before had held for two charges or more
 * (a usage bill, different every time, has no price to change).
 */
function amountChange(r: Recurring, from: string): AmountChange | null {
  const c = r.charges;
  const runStart = (end: number) => {
    let i = end;
    while (i > 0 && c[i - 1].cents === c[end].cents) i--;
    return i;
  };
  const i = runStart(c.length - 1);
  if (i === 0 || c[i].date < from || i - runStart(i - 1) < 2) return null;
  return { ...about(r.h), account: r.account, from_cents: c[i - 1].cents, to_cents: c[i].cents, since: c[i], charges_since: c.length - i };
}

/** It started on or after `from`; not one charged before on another account, which moved. */
function newCharge(r: Recurring, from: string): NewCharge | null {
  const first = r.charges[0];
  if (first.date < from || r.h.charges.some((c) => c.account_id !== r.account_id && c.date < first.date)) return null;
  return { ...about(r.h), account: r.account, first, count: r.charges.length, last_cents: r.charges[r.charges.length - 1].cents };
}

/**
 * Its next charge, the median gap after the last, is more than LATE_DAYS past and fell on or after `from`; not one
 * charged since on another account, which moved.
 */
function stoppedCharge(r: Recurring, today: string, from: string): StoppedCharge | null {
  const last = r.charges[r.charges.length - 1];
  const expected = addDays(last.date, r.gap);
  const late = daysUntil(today, expected);
  if (late <= LATE_DAYS || expected < from || r.h.charges.some((c) => c.account_id !== r.account_id && c.date > last.date)) return null;
  return { ...about(r.h), account: r.account, last, expected, days_late: late };
}

/** Two charges in a row less than PERIOD_DAYS apart, the second on or after `from`: on two accounts, or the same amount on one. */
function duplicates(h: PayeeHistory, from: string): DuplicateCharge[] {
  return h.charges.slice(1).flatMap((b, k) => {
    const a = h.charges[k];
    const sameAccount = a.account_id === b.account_id;
    if (b.date < from || daysUntil(b.date, a.date) >= PERIOD_DAYS || (sameAccount && a.cents !== b.cents)) return [];
    return [{ ...about(h), same_account: sameAccount, charges: [a, b] as [Charge, Charge] }];
  });
}

const newestFirst = <T>(date: (x: T) => string) => (a: T, b: T) => (date(a) < date(b) ? 1 : date(a) > date(b) ? -1 : 0);

/**
 * 週期性扣款檢查 on `today`: among the 週期性扣款 of the last 13 months, what happened in the last RECENT_DAYS days, the
 * latest first. A payee with none is not checked for duplicates either (two coffees on one day are not a duplicate).
 */
export async function recurringCheck(db: D1Database, today: string): Promise<RecurringCheck> {
  const from = addDays(today, -RECENT_DAYS);
  const out: RecurringCheck = { checked: 0, amount_changes: [], new: [], stopped: [], duplicates: [] };
  const add = <T>(list: T[], x: T | null) => x && list.push(x);
  for (const h of await payeeHistory(db, today)) {
    const recurring = recurringOf(h);
    if (!recurring.length) continue;
    out.checked += recurring.length;
    for (const r of recurring) {
      add(out.amount_changes, amountChange(r, from));
      add(out.new, newCharge(r, from));
      add(out.stopped, stoppedCharge(r, today, from));
    }
    out.duplicates.push(...duplicates(h, from));
  }
  out.amount_changes.sort(newestFirst((x) => x.since.date));
  out.new.sort(newestFirst((x) => x.first.date));
  out.stopped.sort(newestFirst((x) => x.expected));
  out.duplicates.sort(newestFirst((x) => x.charges[1].date));
  return out;
}
