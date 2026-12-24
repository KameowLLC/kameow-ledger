// 偵測續約: the renewals and fees that come once a year (or a quarter), found in the 交易 by the AI 指令. They appear
// once or twice a year, too rarely to judge by their gaps, so the AI judges by the payee which ones come back, under
// what name and category (list_renewal_candidates gives it the payees, propose_renewal makes the 新增提醒事項 提案).
// Everything else is worked out here, from the 交易 in cents: which payees are asked about, and the 提醒事項 a judgement
// makes, its next due date (from the last charge, never the AI's) and its note.
// Monthly 訂閱 are listed by src/reports/subscriptions.ts and need no reminder. Which payees are left out (an open
// 提醒事項 keeps one, the owner turned one down) is the 提醒事項 module's (src/deadlines.ts).
import { payeeSummary, type PayeeSummary } from "./ai-view";
import { addMonths, renewalSkips, type DeadlineCategory, type RENEWAL_REPEATS } from "./deadlines";
import { say } from "./i18n";
import { fmtMoney } from "./lib/util";
import { payeeHistory, type PayeeHistory } from "./reports/subscriptions";

/** A rare expense: a single charge, or charges 80 days or more apart. */
const isRare = (h: PayeeHistory) => h.median_gap_days == null || h.median_gap_days >= 80;

/**
 * The payees worth asking the AI about: rare expenses, with their charges in cents, the latest first. Monthly 訂閱 are
 * listed by the program and need no reminder, so they are not asked about; nor are payees 偵測續約 leaves out.
 */
async function rarePayees(db: D1Database, today: string, limit = 150): Promise<PayeeHistory[]> {
  const skip = await renewalSkips(db);
  return (await payeeHistory(db, today)).filter((h) => !skip.has(h.payee) && isRare(h)).slice(0, limit);
}

/** What 偵測續約 sends the AI today (list_renewal_candidates): one summary per rare payee. */
export async function summarizePayees(db: D1Database, today: string, limit = 150): Promise<PayeeSummary[]> {
  return (await rarePayees(db, today, limit)).map(payeeSummary);
}

/** The first date after the last charge, a whole number of periods on, that has not passed. */
export function nextDueAfter(lastDate: string, repeatMonths: number, today: string): string {
  let d = addMonths(lastDate, repeatMonths);
  while (d < today) d = addMonths(d, repeatMonths);
  return d;
}

/** What the AI judged of one payee: it comes back, every `repeat_months`, as this 提醒事項. */
export interface RenewalJudgement {
  /** The payee as list_renewal_candidates gave it (`payee_norm`) */
  payee: string;
  title: string;
  category: DeadlineCategory;
  repeat_months: (typeof RENEWAL_REPEATS)[number];
}

/** The 新增提醒事項 a judgement makes: the AI's title, category and repeat, the program's due date and note. */
export interface RenewalReminder {
  title: string;
  due_date: string;
  repeat_months: RenewalJudgement["repeat_months"];
  category: DeadlineCategory;
  note: string;
  payee_norm: string;
}

/**
 * The 新增提醒事項 a judgement makes `today`, or why there is none: its payee must be one 偵測續約 asks about now (a rare
 * expense of the last 13 months, not left out). The next due date follows the last charge; the note is written from the
 * cents kept here, never read back from the dollars the AI was sent (rule 5).
 */
export async function renewalReminder(db: D1Database, j: RenewalJudgement, today: string): Promise<{ error: string } | { reminder: RenewalReminder }> {
  const payee = j.payee.trim();
  const h = (await payeeHistory(db, today)).find((x) => x.payee === payee);
  if (!h) return { error: `近 13 個月沒有「${payee}」的支出；payee 照 list_renewal_candidates 給的原樣填` };
  const skip = (await renewalSkips(db)).get(payee);
  if (skip === "reminder") return { error: "這個對象已經有提醒事項了" };
  if (skip === "turned_down") return { error: "負責人說過這個對象不用提醒，不要再提案" };
  if (!isRare(h)) return { error: "這個對象不是不常發生的支出（list_renewal_candidates 沒有列它）；每月的訂閱不用提醒事項" };
  const cents = h.charges.map((x) => x.cents);
  const last = h.charges[h.charges.length - 1];
  const [min, max] = [Math.min(...cents), Math.max(...cents)];
  const amount = min === max ? fmtMoney(last.cents) : `${fmtMoney(min)}–${fmtMoney(max)}`;
  return {
    reminder: {
      title: j.title.trim(),
      due_date: nextDueAfter(last.date, j.repeat_months, today),
      repeat_months: j.repeat_months,
      category: j.category,
      note: say("上次 {date} 扣 {last}；近 13 個月 {n} 筆，{amounts}", { date: last.date, last: fmtMoney(last.cents), n: h.charges.length, amounts: amount }),
      payee_norm: h.payee,
    },
  };
}
