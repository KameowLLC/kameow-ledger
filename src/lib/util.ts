/** Wyoming's, where the company is: the day a 交易, a month and a 提醒事項 are counted by, wherever the owner is */
const TZ = "America/Denver";
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(now = Date.now()): string {
  let t = "";
  for (let i = 0, n = now; i < 10; i++, n = Math.floor(n / 32)) t = CROCKFORD[n % 32] + t;
  const rnd = crypto.getRandomValues(new Uint8Array(16));
  let r = "";
  for (const b of rnd) r += CROCKFORD[b % 32];
  return t + r;
}

export const nowIso = () => new Date().toISOString();

/** A URL without the slashes it ends with, so that a path can follow it. */
export function noTrailingSlash(url: string): string {
  let end = url.length;
  while (url[end - 1] === "/") end--;
  return url.slice(0, end);
}

/** 把時間換算成懷俄明州時間的日期（YYYY-MM-DD）。 */
export function bizDate(d: Date | string = new Date()): string {
  const date = typeof d === "string" ? new Date(d) : d;
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

export const periodOf = (date: string) => date.slice(0, 7);

/** 時間戳記換成懷俄明州時間的「YYYY-MM-DD HH:mm」；沒有或是 0001 年這種零時間回 null。 */
export function fmtDateTime(ts: string | null | undefined): string | null {
  if (!ts) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime()) || d.getUTCFullYear() < 2000) return null;
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d);
  const v = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${v("year")}-${v("month")}-${v("day")} ${v("hour")}:${v("minute")}`;
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})/;
const isRealDay = (y: number, m: number, d: number) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
/**
 * 把來源給的日期整理成 YYYY-MM-DD。開頭已經是日期（例如 2026-11-11 或 2026-11-11T00:00:00Z）就取那一天，
 * 不換時區；其他看得懂的格式用 UTC 的那一天。看不懂就回 null，不讓壞掉的日期寫進帳裡。
 */
export function normalizeDay(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const m = DAY_RE.exec(v.trim());
  if (m) return isRealDay(+m[1], +m[2], +m[3]) ? `${m[1]}-${m[2]}-${m[3]}` : null;
  const t = new Date(v);
  return Number.isNaN(t.getTime()) ? null : t.toISOString().slice(0, 10);
}

/** Whether text is a day that exists, written YYYY-MM-DD (2025-13-01 and 2025-02-29 are not). */
export const isDay = (v: string): boolean => normalizeDay(v) === v;

/** 月份（YYYY-MM）的最後一天；格式不對回 null。 */
export function monthEnd(period: string): string | null {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  if (!m || +m[2] < 1 || +m[2] > 12) return null;
  return new Date(Date.UTC(+m[1], +m[2], 0)).toISOString().slice(0, 10);
}

/** 日期所在月份的第一天。 */
export const monthStart = (date: string) => date.slice(0, 8) + "01";

/** 往後推 n 個月的 YYYY-MM（n 是負的就是往前）。 */
export function shiftPeriod(period: string, n: number): string {
  const y = Number(period.slice(0, 4));
  const m = Number(period.slice(5, 7)) - 1 + n;
  const yy = y + Math.floor(m / 12);
  const mm = ((m % 12) + 12) % 12;
  return `${yy}-${String(mm + 1).padStart(2, "0")}`;
}

export function addDays(date: string, n: number): string {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The Monday of the week (Monday to Sunday) a date falls in. */
export function weekStart(date: string): string {
  const day = new Date(date + "T00:00:00Z").getUTCDay(); // 0 = Sunday
  return addDays(date, -((day + 6) % 7));
}

/** 來源給的美元小數（兩位）轉成分。 */
export const toCents = (dollars: number) => Math.round(dollars * 100);

/**
 * The owner's US dollar text in cents, without floating point; null when it is not an amount, or is more than integer
 * cents hold exactly.
 */
export function parseDollars(input: string): number | null {
  const m = /^\s*(-)?\$?\s*(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{1,2}))?\s*$/.exec(input);
  if (!m) return null;
  const whole = Number(m[2].replace(/,/g, ""));
  const frac = Number((m[3] ?? "").padEnd(2, "0") || "0");
  const cents = whole * 100 + frac;
  if (!Number.isSafeInteger(cents)) return null;
  return m[1] ? -cents : cents;
}

/**
 * An amount as plain decimal text, the form `parseDollars` reads back to the same cents: "12.34", "-1234.56", "0.05".
 * No "$" and no thousands separators: for CSV cells and form values (`fmtMoney` is the display form; AI payloads carry
 * `usd` from src/ai-view.ts, built on this). Integer arithmetic only (rule 5); a value that is not integer cents is
 * refused, never rounded.
 */
export function fmtDollars(cents: number): string {
  if (!Number.isSafeInteger(cents)) throw new RangeError("fmtDollars: an amount must be integer cents");
  const abs = Math.abs(cents);
  const frac = abs % 100;
  return `${cents < 0 ? "-" : ""}${(abs - frac) / 100}.${String(frac).padStart(2, "0")}`;
}

export function fmtMoney(cents: number): string {
  const abs = Math.abs(cents);
  const s = `${Math.floor(abs / 100).toLocaleString("en-US")}.${String(abs % 100).padStart(2, "0")}`;
  return (cents < 0 ? "-$" : "$") + s;
}

/** 整理對象名稱：轉大寫、去掉支付前綴和尾端的編號，讓同一個對象每次都長一樣。 */
export function normPayee(raw: string | null | undefined): string {
  if (!raw) return "";
  let s = raw.toUpperCase().trim();
  s = s.replace(/^(SQ|TST|PAYPAL|PP|SP|STRIPE|GOOGLE|DD)\s*\*\s*/, "");
  s = s.replace(/[\s#*-]+[#*]?[A-Z]*\d[\dA-Z-]*$/, ""); // 尾端含數字的編號
  s = s.replace(/[\s,.*#-]+$/, "").replace(/\s+/g, " ");
  return s || raw.toUpperCase().trim();
}

export function csvCell(v: unknown): string {
  // oxlint-disable-next-line typescript/no-base-to-string -- a CSV row holds strings, numbers and nulls only
  let s = v == null ? "" : String(v);
  // 防試算表公式注入。純數字（例如 "-50.00"）不是公式，不加，否則 Excel 會當成文字、加總時被略過
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
