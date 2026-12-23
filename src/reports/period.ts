// 報表期間：網址參數換成日期範圍、範圍對應到選單上的哪個選項、選單要列哪些年份和月份、報表連結。
// 「今天」一律由呼叫端給，這裡不看時鐘。
import { lockedPeriods, openMonthsIn } from "../ledger/periods";
import { addDays, monthEnd, monthStart } from "../lib/util";

export type Range = [from: string, to: string];

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTHS = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"];

/** 一個月（YYYY-MM）的第一天到最後一天；格式不對回 null。 */
export function monthRange(period: string): Range | null {
  const end = monthEnd(period);
  return end ? [`${period}-01`, end] : null;
}

export function presetRange(preset: string, today: string): Range | null {
  const y = Number(today.slice(0, 4));
  const first = monthStart(today);
  if (preset === "this_month") return [first, today];
  if (preset === "last_month") {
    const end = addDays(first, -1);
    return [monthStart(end), end];
  }
  if (preset === "ytd") return [`${y}-01-01`, today];
  if (preset === "last_year") return [`${y - 1}-01-01`, `${y - 1}-12-31`];
  return null;
}

/**
 * 報表的期間。選單送的是 ?year=YYYY&month=…：month 是 01–12（一個月）、all（全年）、ytd（今年至今）、custom（用 from、to）。
 * 也接受 ?period=YYYY-MM、?preset=…、?from=&to=（舊連結）。都沒有就是今年至今。
 */
export function reportRange(q: Record<string, string | undefined>, today: string): Range {
  const year = /^\d{4}$/.test(q.year ?? "") ? q.year! : null;
  const period = q.period ?? (year && /^(0[1-9]|1[0-2])$/.test(q.month ?? "") ? `${year}-${q.month}` : "");
  const month = period ? monthRange(period) : null;
  if (month) return month;
  const custom = (): Range | null => (DAY.test(q.from ?? "") && DAY.test(q.to ?? "") && q.from! <= q.to! ? [q.from!, q.to!] : null);
  if (year && q.month === "custom") return custom() ?? [`${year}-01-01`, `${year}-12-31`];
  if (year && q.month === "ytd") return [`${year}-01-01`, year === today.slice(0, 4) ? today : `${year}-12-31`];
  if (year) return [`${year}-01-01`, `${year}-12-31`];
  return presetRange(q.preset ?? "", today) ?? custom() ?? presetRange("ytd", today)!;
}

export interface RangeChoice {
  year: string;
  /** 01–12、all、ytd 或 custom */
  month: string;
}

/**
 * 從期間推回選單上的年份和月份選項。把結果（custom 時加上 from、to）再丟給 reportRange 會得到同一段期間。
 * 今天剛好是 12/31 時，全年和今年至今是同一段，算全年。
 */
export function rangeChoice(from: string, to: string, today: string): RangeChoice {
  const y = from.slice(0, 4);
  if (monthRange(from.slice(0, 7))?.join() === `${from},${to}`) return { year: y, month: from.slice(5, 7) };
  if (from === `${y}-01-01` && to === `${y}-12-31`) return { year: y, month: "all" };
  if (from === `${y}-01-01` && to === today && y === today.slice(0, 4)) return { year: y, month: "ytd" };
  return { year: y, month: "custom" };
}

export const reportLink = (from: string, to: string) => `/reports?from=${from}&to=${to}`;
/** 一個月的報表連結（關帳頁用）。 */
export const monthReportLink = (period: string) => `/reports?period=${period}`;

export interface PeriodPicker {
  from: string;
  to: string;
  choice: RangeChoice;
  /** 可選的年份，新的在前；closed 是那年已關帳的月數 */
  years: { year: string; closed: number }[];
  /** 選的那年的 12 個月；還沒到的月份不能選 */
  months: { value: string; locked: boolean; disabled: boolean }[];
  /** 選的是今年才有「今年至今」 */
  ytd: boolean;
  /** 期間內還沒關帳的月份。空的就表示數字不會再變 */
  open: string[];
}

/** 報表頁的期間選單。txYears 是有已入帳交易的年份。 */
export function periodPicker(q: Record<string, string | undefined>, today: string, locked: Set<string>, txYears: string[] = []): PeriodPicker {
  const [from, to] = reportRange(q, today);
  const choice = rangeChoice(from, to, today);
  const thisYear = today.slice(0, 4);
  const closed = [...locked];
  // 年份：有交易的年份、有關帳的年份、今年，和目前選的那年
  const years = [...new Set([...txYears, ...closed.map((p) => p.slice(0, 4)), thisYear, choice.year])]
    .filter((y) => /^\d{4}$/.test(y))
    .sort()
    .reverse()
    .map((year) => ({ year, closed: closed.filter((p) => p.startsWith(`${year}-`)).length }));
  const months = MONTHS.map((value) => {
    const p = `${choice.year}-${value}`;
    return { value, locked: locked.has(p), disabled: p > today.slice(0, 7) };
  });
  return { from, to, choice, years, months, ytd: choice.year === thisYear, open: openMonthsIn(locked, from, to) };
}

export async function loadPeriodPicker(db: D1Database, q: Record<string, string | undefined>, today: string): Promise<PeriodPicker> {
  const [locked, txYears] = await Promise.all([
    lockedPeriods(db),
    db.prepare("SELECT DISTINCT substr(txn_date, 1, 4) AS y FROM transactions WHERE status = 'posted' AND txn_date GLOB '[0-9][0-9][0-9][0-9]-*'").all<{ y: string }>(),
  ]);
  return periodPicker(q, today, locked, txYears.results.map((r) => r.y));
}
