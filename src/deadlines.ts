// 提醒事項 (deadlines): the built-in filing deadlines that follow from the formation date, and the owner's own
// (renewals and the like, optionally repeating monthly, quarterly or yearly), and which payees 偵測續約 leaves out: a
// payee whose 提醒事項 is open, or one the owner turned down (src/reminders-ai.ts finds the payees, the AI 指令 proposes).
//
// The 警示 of a 提醒事項 follow from its state as of a given day. Every change in this module takes that day and ends
// by bringing the built-ins and every 提醒事項's 警示 in line with it (`change` → `checkDeadlines`), so no caller has to
// remember a refresh and none can leave a 警示 stale. The site passes bizDate(); tests pass a fixed day.
// Every change also holds, in SQL, the state it was decided on (see `change`), so pressing a button twice at once
// changes the 提醒事項 once. The AI 指令's 提案 for 提醒事項 (src/command/proposals.ts) are confirmed through the same
// changes, with the 提案's claim in the same batch.
// The unclosed-month 警示 belongs to 關帳 (src/ledger/periods.ts).
import { msg, say, type Label, type Message, type Value } from "./i18n";
import { choiceField, dayField, readForm, str, textField, type Form } from "./lib/form";
import { LedgerError } from "./lib/errors";
import { commitChange, guardedChange, rowAudit, type Actor, type CommitWith, type GuardedStatements } from "./lib/audit";
import { CATEGORY_LABEL } from "./labels";
import { getSettings } from "./settings";
import { DEADLINE_ALERTS, conditionEnded, conditionHolds, conditionHoldsOnlyFor, isDeadlineAlert } from "./alerts";
import { addDays, monthEnd, nowIso, periodOf, shiftPeriod, ulid } from "./lib/util";

export type DeadlineKind = "form_5472" | "wy_annual_report" | "custom";

export interface Deadline {
  id: string;
  key: string | null;
  kind: DeadlineKind;
  title: string;
  due_date: string;
  note: string | null;
  /** 舊欄位，改看 repeat_months */
  repeat_yearly: number;
  /** 0 = 不重複，1 = 每月，3 = 每季，12 = 每年 */
  repeat_months: number;
  /** renewal / tax / other */
  category: string;
  /** 由 AI 從哪個交易對象偵測而來；手動新增的是 NULL */
  payee_norm: string | null;
  extended: number;
  /** 上次寄通知信時的提醒程度和時間 */
  notified_level: string | null;
  notified_at: string | null;
  done_at: string | null;
  created_at: string;
}

/** 剩幾天到期以內算「緊急」（警示升級成 error） */
export const URGENT_DAYS = 7;

const weekday = (date: string) => new Date(date + "T00:00:00Z").getUTCDay();

/** 華盛頓特區解放日（4/16）的放假日：遇週六提前到週五、遇週日延到週一。IRS 期限遇到它也要順延。 */
function emancipationDay(year: number): string {
  const d = `${year}-04-16`;
  const w = weekday(d);
  return w === 6 ? addDays(d, -1) : w === 0 ? addDays(d, 1) : d;
}

/** IRS 規則：期限落在週末或法定假日時，順延到下一個工作日。 */
export function irsDueDate(date: string): string {
  const holiday = emancipationDay(Number(date.slice(0, 4)));
  let d = date;
  while (weekday(d) === 0 || weekday(d) === 6 || d === holiday) d = addDays(d, 1);
  return d;
}

export const daysUntil = (due: string, today: string) => Math.round((Date.parse(due + "T00:00:00Z") - Date.parse(today + "T00:00:00Z")) / 86400_000);

export const REPEAT_OPTIONS = [0, 1, 3, 12] as const;
export type RepeatMonths = (typeof REPEAT_OPTIONS)[number];

/** 往後 n 個月的同一天；那個月沒有這一天（例如 1/31 → 2 月）就用月底。 */
export function addMonths(date: string, n: number): string {
  const p = shiftPeriod(periodOf(date), n);
  const day = `${p}-${date.slice(8, 10)}`;
  const last = monthEnd(p)!;
  return day > last ? last : day;
}

/** 同月同日的明年；2/29 改成 2/28。 */
export const nextYear = (date: string) => addMonths(date, 12);

interface BuiltIn {
  key: string;
  kind: Exclude<DeadlineKind, "custom">;
  due_date: string;
}

/** The words of a built-in 提醒事項: its title, by the year in its key, and its note. */
const BUILT_IN: Record<BuiltIn["kind"], { title: (year: number) => Message; note: Label }> = {
  form_5472: {
    title: (year) => msg("{year} 年度 Form 5472 + pro forma Form 1120", { year }),
    note: "Form 5472 附在 pro forma Form 1120 一起送。逾期或漏報每份罰 $25,000。來不及的話，在期限前送 Form 7004 可以延到 10 月 15 日（送出後到提醒事項頁按「標記已申請延期」）。",
  },
  wy_annual_report: {
    title: (year) => msg("{year} 懷俄明州年報與執照稅", { year }),
    note: "在懷俄明州務卿網站線上申報，繳執照稅（最低 $60）。逾期 60 天州政府會撤銷公司登記。",
  },
};
const keyYear = (key: string) => Number(key.split(":")[1]);

/** What a 提醒事項 is called: a built-in one by the system's words, any other as it was written. */
const titleOf = (d: Pick<Deadline, "kind" | "key" | "title">): Value => (d.kind === "custom" ? d.title : BUILT_IN[d.kind].title(keyYear(d.key!)));
/** A 提醒事項 as every reader gets it: a built-in one's title and note in the language of now, whatever its row was written with. */
const inWords = (d: Deadline): Deadline => (d.kind === "custom" ? d : { ...d, title: say(BUILT_IN[d.kind].title(keyYear(d.key!))), note: say(BUILT_IN[d.kind].note) });

/** 依成立日算出今年前後該有的內建期限。 */
export function builtInDeadlines(formationDate: string, today: string): BuiltIn[] {
  const fy = Number(formationDate.slice(0, 4));
  const ty = Number(today.slice(0, 4));
  const out: BuiltIn[] = [];
  // 稅務年度 = 日曆年。去年和今年度的申報（今年度的期限在明年 4 月）。
  for (const y of [ty - 1, ty]) {
    if (y < fy) continue;
    out.push({ key: `form_5472:${y}`, kind: "form_5472", due_date: irsDueDate(`${y + 1}-04-15`) });
  }
  // 懷俄明州年報：每年成立月份的 1 號，從成立隔年開始。
  for (const y of [ty, ty + 1]) {
    if (y <= fy) continue;
    out.push({ key: `wy_annual_report:${y}`, kind: "wy_annual_report", due_date: `${y}-${formationDate.slice(5, 7)}-01` });
  }
  return out;
}

/**
 * Writes the built-in ones that should exist. When the formation date changes, those neither done nor extended move with
 * it, and one that should not exist any more is deleted.
 */
async function ensureBuiltIns(db: D1Database, formationDate: string, today: string) {
  const fy = Number(formationDate.slice(0, 4));
  const want = builtInDeadlines(formationDate, today);
  const stmts = want.map((d) =>
    db
      .prepare(
        `INSERT INTO deadlines (id, key, kind, title, due_date, note, category, created_at) VALUES (?, ?, ?, ?, ?, ?, 'tax', ?)
         ON CONFLICT(key) DO UPDATE SET due_date = excluded.due_date WHERE done_at IS NULL AND extended = 0`,
      )
      .bind(ulid(), d.key, d.kind, say(BUILT_IN[d.kind].title(keyYear(d.key))), d.due_date, say(BUILT_IN[d.kind].note), nowIso()),
  );
  const { results: open } = await db.prepare("SELECT id, key, kind FROM deadlines WHERE kind != 'custom' AND done_at IS NULL").all<{ id: string; key: string; kind: string }>();
  for (const d of open) {
    const y = keyYear(d.key);
    if (d.kind === "form_5472" ? y < fy : y <= fy) stmts.push(db.prepare("DELETE FROM deadlines WHERE id = ?").bind(d.id));
  }
  if (stmts.length) await db.batch(stmts);
}

export type Level = (typeof DEADLINE_ALERTS)[number];
const LEVELS = DEADLINE_ALERTS;
export { isDeadlineAlert };

function levelMessage(d: Deadline, level: Level): Message {
  const says = { title: titleOf(d), date: d.due_date };
  return level === "deadline_overdue"
    ? msg("{title}：到期日 {date} 已經過了。辦完後到提醒事項頁標記完成。", says)
    : level === "deadline_urgent"
      ? msg("{title}：到期日 {date}，剩 {days} 天以內。", { ...says, days: URGENT_DAYS })
      : msg("{title}：到期日 {date}，快到了。", says);
}

/**
 * Each stage's 警示 hold for exactly the open 提醒事項 at that stage. One that moved to another stage, was completed or
 * no longer exists loses its 警示; a changed due date shows in the refreshed message.
 */
async function setDeadlineAlerts(db: D1Database, open: OpenDeadline[]) {
  for (const level of LEVELS) {
    await conditionHoldsOnlyFor(db, level, new Map(open.filter((d) => d.due.level === level).map((d) => [d.id, levelMessage(d, level)])));
  }
}

export function levelOf(d: Deadline, today: string, reminderDays: number): Level | null {
  if (d.done_at) return null;
  const days = daysUntil(d.due_date, today);
  if (days < 0) return "deadline_overdue";
  // 每月的事項（訂閱扣款等）每個月都會到期：只在最後 7 天提醒，而且不標紅，逾期才標紅
  if (d.repeat_months === 1) return days <= URGENT_DAYS ? "deadline" : null;
  if (days <= URGENT_DAYS) return "deadline_urgent";
  if (days <= reminderDays) return "deadline";
  return null;
}

/**
 * Brings the 提醒事項 in line with their state as of today: the built-ins that should exist (or the 警示 asking for the
 * formation date), and each stage's 警示 for exactly the open ones at that stage. The daily job and a settings change
 * call it; every change in this module ends with it.
 */
export async function checkDeadlines(db: D1Database, today: string) {
  const s = await getSettings(db);
  if (s.formation_date) {
    await conditionEnded(db, "setup_formation_date", null);
    await ensureBuiltIns(db, s.formation_date, today);
  } else {
    await conditionHolds(db, "setup_formation_date", null, msg("到設定頁填公司成立日，系統才能算出 Form 5472 和懷俄明州年報的期限。"));
  }
  const results = await openDeadlines(db, today);
  const overdue = results.filter((d) => d.due.level === "deadline_overdue").length;
  const soon = results.filter((d) => d.due.level && d.due.level !== "deadline_overdue").length;
  await setDeadlineAlerts(db, results);
  return { open: results.length, soon, overdue };
}

/**
 * Every change to a 提醒事項 runs here: a guarded change (`guardedChange`, src/lib/audit.ts) committed with the
 * caller's own statements (`commitChange`), then, if it changed the row, the 警示 as of today. Returns whether it
 * changed the row; with statements of the caller's, a change that did not is refused (409).
 *
 * Each change holds in its guard the state it was decided on (the 提醒事項 still open, not done yet…). Two presses at
 * the same moment both read that state before either writes; the first batch changes it, so the second finds its guard
 * false and writes nothing, its audit entry and a next period included. A caller's own statements (`commitWith`: the
 * AI 指令 claims its 提案 there) follow it in the same batch: all or none.
 */
async function change(db: D1Database, today: string, g: GuardedStatements, commitWith: D1PreparedStatement[] = []): Promise<boolean> {
  const changed = (await commitChange(db, g, { commitWith })) === "changed";
  if (changed) await checkDeadlines(db, today);
  return changed;
}

type Column = keyof Deadline;
/** Every column of a 提醒事項: what a deleted one's audit entry records. */
const ALL_COLUMNS = Object.keys({
  id: 0, key: 0, kind: 0, title: 0, due_date: 0, note: 0, repeat_yearly: 0, repeat_months: 0, category: 0, payee_norm: 0, extended: 0,
  notified_level: 0, notified_at: 0, done_at: 0, created_at: 0,
} satisfies Record<Column, 0>) as Column[];
/** What a created 提醒事項's audit entry records. */
const CREATED_COLUMNS: Column[] = ["id", "key", "kind", "title", "due_date", "note", "repeat_months", "category", "payee_norm"];

/** How many days are left, as the pages, the status mail and the reminder mail all say it. */
export function dueText(due: string, today: string): string {
  const n = daysUntil(due, today);
  return n < 0 ? say("逾期 {n} 天", { n: -n }) : n === 0 ? say("今天到期") : say("還有 {n} 天", { n });
}

export interface DueStatus {
  /** 還有幾天到期；負的是逾期 */
  days: number;
  /** 提醒到哪個階段；還沒進入提醒期（或已完成）是 null。和總覽的警示是同一個判斷 */
  level: Level | null;
  text: string;
  /** 標籤顏色：err 紅、warn 黃、空的不標 */
  tone: "err" | "warn" | "";
}

/** 一個提醒事項現在有多急。reminderDays 是設定頁的「到期前幾天開始提醒」。 */
export function dueStatus(d: Deadline, today: string, reminderDays: number): DueStatus {
  const level = levelOf(d, today, reminderDays);
  return { days: daysUntil(d.due_date, today), level, text: dueText(d.due_date, today), tone: level === "deadline" ? "warn" : level ? "err" : "" };
}

export type OpenDeadline = Deadline & { due: DueStatus };

/** 還沒完成的提醒事項，快到期的在前，每一筆附上現在有多急。 */
export async function openDeadlines(db: D1Database, today: string, limit = 1000): Promise<OpenDeadline[]> {
  const [{ reminder_days }, { results }] = await Promise.all([
    getSettings(db),
    db.prepare("SELECT * FROM deadlines WHERE done_at IS NULL ORDER BY due_date LIMIT ?").bind(limit).all<Deadline>(),
  ]);
  return results.map((d) => ({ ...inWords(d), due: dueStatus(d, today, reminder_days) }));
}

/** 最近完成的提醒事項，新的在前。 */
export async function doneDeadlines(db: D1Database, limit = 50): Promise<Deadline[]> {
  const { results } = await db.prepare("SELECT * FROM deadlines WHERE done_at IS NOT NULL ORDER BY done_at DESC LIMIT ?").bind(limit).all<Deadline>();
  return results.map(inWords);
}

// Notices: the 提醒事項通知信 (src/reminder-email.ts) tells the owner about each 提醒事項 once at each stage (it
// enters its reminder period, 7 days or fewer are left, it is overdue), and again every OVERDUE_REPEAT_DAYS while it
// stays overdue. The record of a 提醒事項's last notice (notified_level: the stage; notified_at: the day) is kept here
// and read nowhere else: this module answers which 提醒事項 are due a notice today, and records which were just sent.

/** While a 提醒事項 stays overdue, how many days pass between its notices. */
export const OVERDUE_REPEAT_DAYS = 7;

/** A notice a 提醒事項 is due: the 提醒事項 and the stage it is at. */
export interface Notice {
  deadline: OpenDeadline;
  level: Level;
}

/**
 * The 提醒事項 due a notice today, soonest due first: each at a stage it was not last noticed at, and each overdue
 * OVERDUE_REPEAT_DAYS or more since its last notice. Reads only: asking twice gives the same answer.
 */
export async function dueNotices(db: D1Database, today: string): Promise<Notice[]> {
  const due: Notice[] = [];
  for (const d of await openDeadlines(db, today)) {
    const level = d.due.level;
    if (!level) continue;
    const again = level === "deadline_overdue" && !!d.notified_at && daysUntil(today, d.notified_at) >= OVERDUE_REPEAT_DAYS;
    if (level !== d.notified_level || again) due.push({ deadline: d, level });
  }
  return due;
}

/**
 * Records that `sent` went out today, each at its stage; today is the day an overdue one's next notice counts from.
 * It also forgets the record of each 提醒事項 that is out of its reminder period today (extended, say), so it is
 * noticed again when it comes back. Called once the mail went out, or with none when there was nothing to send.
 */
export async function noticesSent(db: D1Database, sent: readonly Notice[], today: string): Promise<void> {
  const forget = (await openDeadlines(db, today)).filter((d) => !d.due.level && d.notified_level);
  const stmts = [
    ...forget.map((d) => db.prepare("UPDATE deadlines SET notified_level = NULL, notified_at = NULL WHERE id = ?").bind(d.id)),
    ...sent.map((n) => db.prepare("UPDATE deadlines SET notified_level = ?, notified_at = ? WHERE id = ?").bind(n.level, today, n.deadline.id)),
  ];
  if (stmts.length) await db.batch(stmts);
}

export async function getDeadline(db: D1Database, id: string): Promise<Deadline | null> {
  const d = await db.prepare("SELECT * FROM deadlines WHERE id = ?").bind(id).first<Deadline>();
  return d && inWords(d);
}

async function mustGet(db: D1Database, id: string) {
  const d = await getDeadline(db, id);
  if (!d) throw new LedgerError("找不到這個提醒事項", 404);
  return d;
}

/** 每月的訂閱不在這裡：它們由 reports/subscriptions.ts 從交易直接算出來，不用提醒。 */
export const CATEGORIES = ["renewal", "tax", "other"] as const;
export type DeadlineCategory = (typeof CATEGORIES)[number];

export interface DeadlineInput {
  title: string;
  due_date: string;
  note: string | null;
  repeat_months: number;
  category: DeadlineCategory;
}

/** A new 提醒事項's fields, by name: the page's form, `addCustomDeadline` and the AI's 提案 take them from here. */
export const DEADLINE_FIELDS = {
  title: textField("項目", 200, { required: true }),
  due_date: dayField("到期日"),
  repeat_months: choiceField<number>("重複方式", REPEAT_OPTIONS, { empty: 0 }),
  category: choiceField("類別", CATEGORIES, { empty: "other" }),
  note: textField("說明", 500),
};

/** The form of a new 提醒事項. The 每年重複 checkbox of an old form is 12 months. Throws LedgerError on a value a field cannot take. */
export function deadlineFromForm(b: Form): DeadlineInput {
  const v = readForm({ ...b, repeat_months: str(b.repeat_months) || (b.repeat_yearly ? "12" : "") }, DEADLINE_FIELDS);
  return { ...v, note: v.note || null };
}

type CustomInput = { title: string; due_date: string; note: string | null; repeat_months: number; category?: string; payee_norm?: string | null };

/** The statements that add custom 提醒事項 `id` and its audit entry (the row as written). */
function insertCustom(db: D1Database, id: string, input: CustomInput, actor: Actor): GuardedStatements {
  const category = input.category ?? "other";
  const { title, note, repeat_months, category: kind } = DEADLINE_FIELDS;
  const wrong = title.problem(input.title) ?? repeat_months.problem(input.repeat_months) ?? kind.problem(category) ?? note.problem(input.note);
  if (wrong) throw wrong;
  return {
    entity: "deadline",
    statements: [
      db
        .prepare(
          `INSERT INTO deadlines (id, kind, title, due_date, note, repeat_yearly, repeat_months, category, payee_norm, created_at)
           VALUES (?, 'custom', ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(id, input.title, input.due_date, input.note, input.repeat_months === 12 ? 1 : 0, input.repeat_months, category, input.payee_norm ?? null, nowIso()),
      rowAudit(db, { entity: "deadline", id }, { actor, action: "create", after: { fromRow: CREATED_COLUMNS } }),
    ],
    changed: (results) => (results[0]?.meta.changes ?? 0) > 0,
  };
}

/**
 * `id`: the new 提醒事項's id, for a caller that needs it before the write. `commitWith`, here and in the changes below:
 * the AI 指令 claims the 提案 it confirms in the same batch, so a 提案 is never left open beside the 提醒事項 it
 * changed, and a second confirmation writes nothing.
 */
export async function addCustomDeadline(db: D1Database, input: CustomInput, today: string, actor: Actor = "user", opts: { id?: string } & CommitWith = {}) {
  const id = opts.id ?? ulid();
  await change(db, today, insertCustom(db, id, input, actor), opts.commitWith);
  return id;
}

/** A change to a 提醒事項 that exists. Adding one is addCustomDeadline; deleting one is the 提醒事項 page's alone. */
export type DeadlineChange = { action: "complete" } | { action: "reopen" } | { action: "extend" } | { action: "category"; category: string };

/**
 * Why `c` would not change 提醒事項 `d` now: `refused`, it cannot take that change (the change throws this); `already`,
 * it is so already (the change returns false and writes nothing). null when it would change it. The changes below
 * decide with this, and the AI 指令's 提案 card says it before the owner confirms.
 */
export function changeBlocker(d: Deadline, c: DeadlineChange): { refused: Message } | { already: Message } | null {
  switch (c.action) {
    case "complete":
      return d.done_at ? { already: msg("已經完成了") } : null;
    case "reopen":
      return d.done_at ? null : { already: msg("還沒完成，不用改回未完成") };
    case "extend":
      if (d.kind !== "form_5472") return { refused: msg("只有 Form 5472 可以申請延期") };
      return d.done_at ? { already: msg("已經完成了") } : d.extended ? { already: msg("已經延期了") } : null;
    case "category":
      if (d.kind !== "custom") return { refused: msg("系統產生的提醒事項類別不能改") };
      if (!DEADLINE_FIELDS.category.has(c.category)) return { refused: DEADLINE_FIELDS.category.problem(c.category)!.said };
      return d.category === c.category ? { already: msg("已經是「{category}」了", { category: CATEGORY_LABEL[c.category] }) } : null;
  }
}

/**
 * 提醒事項 `id`, when `c` would change it; null when it is so already. Throws when it cannot take `c`, and, for a
 * caller whose own statements ride on the change (`commitWith`), when it is so already: as `commitChange` refuses a
 * change with nothing to change, so that those statements never run alone.
 */
async function changing(db: D1Database, id: string, c: DeadlineChange, opts: CommitWith = {}): Promise<Deadline | null> {
  const d = await mustGet(db, id);
  const blocker = changeBlocker(d, c);
  if (blocker && "refused" in blocker) throw new LedgerError(blocker.refused);
  if (blocker && opts.commitWith?.length) throw new LedgerError(msg("{already}，沒有變更", { already: blocker.already }), 409);
  return blocker ? null : d;
}

/** The due date of the period completing `d` schedules: a repeating custom 提醒事項's next; null for any other. */
export const nextPeriodDue = (d: Pick<Deadline, "kind" | "repeat_months" | "due_date">): string | null =>
  d.kind === "custom" && d.repeat_months > 0 ? addMonths(d.due_date, d.repeat_months) : null;

/** Where a Form 5472's deadline moves once Form 7004 was sent: October 15 of its year (later if that is a holiday). */
export const extendedDueDate = (d: Pick<Deadline, "due_date">): string => irsDueDate(`${d.due_date.slice(0, 4)}-10-15`);

/**
 * Marks a 提醒事項 done. A repeating custom one gets its next period (next month, quarter or year), copied from the
 * row. Returns false when it was done already, by an earlier press or one at the same moment.
 */
export async function completeDeadline(db: D1Database, id: string, today: string, actor: Actor = "user", opts: CommitWith = {}): Promise<boolean> {
  const d = await changing(db, id, { action: "complete" }, opts);
  if (!d) return false;
  const OPEN = "done_at IS NULL";
  const at = nowIso();
  const next = nextPeriodDue(d);
  const nextPeriod = next
    ? [
        db
          .prepare(
            `INSERT INTO deadlines (id, kind, title, due_date, note, repeat_yearly, repeat_months, category, payee_norm, created_at)
             SELECT ?, 'custom', title, ?, note, repeat_months = 12, repeat_months, category, payee_norm, ? FROM deadlines WHERE id = ? AND ${OPEN}`,
          )
          .bind(ulid(), next, at, id),
      ]
    : [];
  const g = guardedChange(db, {
    entity: "deadline",
    id,
    guard: OPEN,
    before: nextPeriod,
    set: "done_at = ?",
    setBinds: [at],
    audit: { actor, action: "complete", before: { fromRow: ["done_at"] }, after: { done_at: at } },
  });
  return change(db, today, g, opts.commitWith);
}

/** Back to not done. Returns false when it was not done. */
export async function reopenDeadline(db: D1Database, id: string, today: string, actor: Actor = "user", opts: CommitWith = {}): Promise<boolean> {
  if (!(await changing(db, id, { action: "reopen" }, opts))) return false;
  const g = guardedChange(db, {
    entity: "deadline",
    id,
    guard: "done_at IS NOT NULL",
    set: "done_at = NULL",
    audit: { actor, action: "reopen", before: { fromRow: ["done_at"] }, after: { done_at: null } },
  });
  return change(db, today, g, opts.commitWith);
}

/** Form 7004 was sent for a Form 5472: its deadline moves to October 15 (later if that is a holiday). Once only. */
export async function extendDeadline(db: D1Database, id: string, today: string, actor: Actor = "user", opts: CommitWith = {}): Promise<boolean> {
  const d = await changing(db, id, { action: "extend" }, opts);
  if (!d) return false;
  const due = extendedDueDate(d);
  const g = guardedChange(db, {
    entity: "deadline",
    id,
    guard: "extended = 0 AND done_at IS NULL",
    set: "due_date = ?, extended = 1",
    setBinds: [due],
    audit: { actor, action: "extend", before: { fromRow: ["due_date"] }, after: { due_date: due } },
  });
  return change(db, today, g, opts.commitWith);
}

/**
 * Changes the category; the built-in deadlines are always 報稅. No 警示 depends on the category, so this takes no day.
 * Returns false when it had that category already.
 */
export async function setDeadlineCategory(db: D1Database, id: string, category: string, actor: Actor = "user", opts: CommitWith = {}): Promise<boolean> {
  if (!(await changing(db, id, { action: "category", category }, opts))) return false;
  const g = guardedChange(db, {
    entity: "deadline",
    id,
    guard: "kind = 'custom' AND category IS NOT ?",
    binds: [category],
    set: "category = ?",
    setBinds: [category],
    audit: { actor, action: "categorize", before: { fromRow: ["category"] }, after: { category } },
  });
  return (await commitChange(db, g, opts)) === "changed";
}

export async function deleteCustomDeadline(db: D1Database, id: string, today: string, actor: Actor = "user"): Promise<boolean> {
  const d = await mustGet(db, id);
  if (d.kind !== "custom") throw new LedgerError("系統產生的提醒事項不能刪除，辦完請標記完成");
  const g = guardedChange(db, { entity: "deadline", id, guard: "kind = 'custom'", set: null, audit: { actor, action: "delete", before: { fromRow: ALL_COLUMNS } } });
  return change(db, today, g);
}

// ---- 偵測續約 ----
// 偵測續約 (the AI 指令's list_renewal_candidates and propose_renewal, src/reminders-ai.ts) proposes a 新增提醒事項 for a
// payee whose charges come back once a year or a quarter. The 提醒事項 it adds keeps the payee; a payee the owner turned
// down (不要 on its 提案) is remembered for good. Neither is proposed again.

/** How often a 偵測續約 提案 repeats: 訂閱 are listed from the 交易 and never become 提醒事項, so no monthly ones. */
export const RENEWAL_REPEATS = [3, 12] as const;

/** Why 偵測續約 leaves a payee out: an open 提醒事項 keeps it (`reminder`), or the owner turned it down (`turned_down`). */
export type RenewalSkip = "reminder" | "turned_down";

/** The payees 偵測續約 leaves out, and why (an open 提醒事項 first, when both). */
export async function renewalSkips(db: D1Database): Promise<Map<string, RenewalSkip>> {
  const { results } = await db
    .prepare(
      `SELECT payee_norm, 'turned_down' AS why FROM renewal_turned_down
       UNION ALL SELECT payee_norm, 'reminder' FROM deadlines WHERE payee_norm IS NOT NULL AND done_at IS NULL`,
    )
    .all<{ payee_norm: string; why: RenewalSkip }>();
  const skips = new Map<string, RenewalSkip>();
  for (const r of results) if (skips.get(r.payee_norm) !== "reminder") skips.set(r.payee_norm, r.why);
  return skips;
}

/**
 * The statement that remembers for good that the owner turned `payee` down, with the title it was proposed under. The
 * AI 指令 runs it in the batch that marks the 提案 dismissed; once remembered, it stays as it was.
 */
export const turnDownRenewal = (db: D1Database, payee: string, title: string): D1PreparedStatement =>
  db.prepare("INSERT INTO renewal_turned_down (payee_norm, title, turned_down_at) VALUES (?, ?, ?) ON CONFLICT(payee_norm) DO NOTHING").bind(payee, title, nowIso());
