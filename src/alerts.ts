// 警示 (alerts): the only module that reads or writes the alerts table.
//
// Each kind has one entry in ALERT_KINDS: what its ref names, how serious it is, which page deals with it, and how it
// ends. A condition (a balance that does not match, a job that failed) is cleared by the system as soon as it no longer
// holds; an event (a transaction that arrived after its month was closed) happened once and stays until the owner marks
// it 已處理. Callers only report what they found: a condition holds, no longer holds, holds for exactly these subjects,
// or was checked for these subjects only; an event happened. This module decides whether that inserts, refreshes or
// resolves a row.
// A kind without an entry does not compile, and the types refuse a ref where a kind has no subject and vice versa.
// What a 警示 says is a Message (src/i18n.ts), kept as one: it reads in the language of the day it is looked at.
import { msg, said, stored, type Message, type Value } from "./i18n";
import { CHANGED_SQL, auditEntry, commitChange, type Actor, type CommitWith } from "./lib/audit";
import { nowIso, ulid } from "./lib/util";

export type Severity = "info" | "warning" | "error";

export interface AlertPage {
  href: string;
  label: Message;
}

const PAGE = {
  deadlines: { href: "/deadlines", label: msg("查看提醒事項") },
  periods: { href: "/periods", label: msg("去關帳") },
  settings: { href: "/settings", label: msg("去設定") },
  reconciliation: { href: "/reconciliation", label: msg("查看對帳") },
  accounts: { href: "/accounts", label: msg("查看帳戶") },
} as const satisfies Record<string, AlertPage>;

/** What a kind's ref names. "system": the kind is about the whole system and its ref is null. */
type Subject = "transaction" | "account" | "job" | "deadline" | "period" | "source_txn" | "system";

type KindSpec = {
  /** condition: true or no longer true, cleared by the system. event: happened once, cleared by the owner (已處理). */
  lifecycle: "condition" | "event";
  /** "per_subject": the caller gives it with each report (job_failed: JOBS[job].onFail in src/job-runs.ts). */
  severity: Severity | "per_subject";
} & (
  // page: where the owner deals with it; "subject": the page of the transaction the ref names; null: no page.
  | { about: "transaction"; page: AlertPage | "subject" | null }
  | { about: Exclude<Subject, "transaction">; page: AlertPage | null }
);

export const ALERT_KINDS = {
  // Conditions: the system clears them.
  /** A scheduled job's last run failed. ref: the job (JOBS in src/job-runs.ts). */
  job_failed: { about: "job", lifecycle: "condition", severity: "per_subject", page: null },
  /** No successful backup for more than 2 days. */
  backup_stale: { about: "system", lifecycle: "condition", severity: "error", page: null },
  /** The last call to the AI classifier failed. */
  ai_failed: { about: "system", lifecycle: "condition", severity: "warning", page: null },
  /** The formation date is not set, so the built-in deadlines cannot be computed. */
  setup_formation_date: { about: "system", lifecycle: "condition", severity: "info", page: PAGE.settings },
  /** The book balance of an account differs from the bank's. ref: the account. */
  balance_mismatch: { about: "account", lifecycle: "condition", severity: "error", page: PAGE.reconciliation },
  /**
   * A Treasury transaction's amount does not match the difference between its balance and the one before it. ref: the
   * transaction's id at the source (treasury:…). Ends when a sync reads that transaction again and it agrees.
   */
  treasury_amount_check: { about: "source_txn", lifecycle: "condition", severity: "warning", page: PAGE.reconciliation },
  /** An internal transfer found no other side for more than 7 days. ref: the transaction. */
  transfer_unmatched: { about: "transaction", lifecycle: "condition", severity: "warning", page: "subject" },
  /** STRIPE_ACCOUNTS does not read; no Stripe account is synced until it does. The message names the problem, never a key. */
  stripe_config: { about: "system", lifecycle: "condition", severity: "error", page: null },
  /** A Stripe account holds a balance in a currency other than USD, which the ledger does not keep. ref: the account. */
  stripe_currency: { about: "account", lifecycle: "condition", severity: "warning", page: PAGE.reconciliation },
  /** A month with posted transactions is still open after the 15th of the next month. ref: the month (YYYY-MM). */
  period_unclosed: { about: "period", lifecycle: "condition", severity: "warning", page: PAGE.periods },
  /** A closed month's archive files could not be stored in R2. ref: the month (YYYY-MM). Ends when they are. */
  archive_not_stored: { about: "period", lifecycle: "condition", severity: "warning", page: PAGE.periods },
  /** The three stages of a 提醒事項: due soon, due within 7 days, overdue. ref: the deadline. */
  deadline: { about: "deadline", lifecycle: "condition", severity: "warning", page: PAGE.deadlines },
  deadline_urgent: { about: "deadline", lifecycle: "condition", severity: "error", page: PAGE.deadlines },
  deadline_overdue: { about: "deadline", lifecycle: "condition", severity: "error", page: PAGE.deadlines },

  // Events: the owner clears them.
  /** A transaction arrived after its month was closed and was recorded today. ref: the transaction. */
  late_arrival: { about: "transaction", lifecycle: "event", severity: "warning", page: "subject" },
  /**
   * The source tried to change a transaction in a closed month; nothing was written. ref: the transaction. It ends by
   * itself once the month is reopened and a sync has written the change.
   */
  locked_change: { about: "transaction", lifecycle: "event", severity: "error", page: "subject" },
  /** The source changed the amount of a confirmed transaction. ref: the transaction. */
  amount_changed: { about: "transaction", lifecycle: "event", severity: "warning", page: "subject" },
  /** A Stripe payment carries sales tax: no 規則 or AI files it, and it waits on 待分類 for the owner (ADR 0011 §11). ref: the transaction. */
  stripe_sales_tax: { about: "transaction", lifecycle: "event", severity: "warning", page: "subject" },
  /**
   * A Mercury deposit from Stripe in a closed month is filed as something other than 8000 although it is the Mercury side
   * of a Stripe payout: an 調整 to 8000 is proposed on its page (ADR 0011 §13). The owner confirms it there or marks the
   * 警示 已處理 to keep the 分類; it ends by itself once an 調整 moves the 交易 to 8000. ref: the transaction.
   */
  stripe_deposit_adjust: { about: "transaction", lifecycle: "event", severity: "warning", page: "subject" },
  /**
   * The source no longer lists an account, which is 停用 since: closed there, or taken out of STRIPE_ACCOUNTS. ref: the
   * account. It ends by itself when the account is listed again.
   */
  account_gone: { about: "account", lifecycle: "event", severity: "warning", page: PAGE.accounts },
  /** A Mercury transaction had a date that could not be read and was not written. ref: its id at the source. */
  bad_source_date: { about: "source_txn", lifecycle: "event", severity: "warning", page: null },
} as const satisfies Record<string, KindSpec>;

type Spec = typeof ALERT_KINDS;
export type AlertKind = keyof Spec;
export type ConditionKind = { [K in AlertKind]: Spec[K]["lifecycle"] extends "condition" ? K : never }[AlertKind];
export type EventKind = Exclude<AlertKind, ConditionKind>;
/** The ref a kind takes: null when it is about the whole system, the subject's ID otherwise. */
type Ref<K extends AlertKind> = K extends unknown ? (Spec[K]["about"] extends "system" ? null : string) : never;
/** A kind whose severity the catalogue leaves to the caller takes it as the last argument; the others take none. */
type SeverityArg<K extends AlertKind> = K extends unknown ? (Spec[K]["severity"] extends Severity ? [] : [severity: Severity]) : never;
type SubjectConditionKind = { [K in ConditionKind]: Ref<K> extends string ? K : never }[ConditionKind];

/** The three stages of a 提醒事項, from the least to the most urgent. */
export const DEADLINE_ALERTS = ["deadline", "deadline_urgent", "deadline_overdue"] as const satisfies readonly ConditionKind[];
/** The kinds the 對帳 page lists. */
export const RECON_ALERTS = ["balance_mismatch", "transfer_unmatched", "treasury_amount_check", "stripe_currency"] as const satisfies readonly AlertKind[];

export interface Alert {
  id: string;
  kind: AlertKind;
  severity: Severity;
  /** What it says, in the language of now */
  message: string;
  /** The same as it is kept, in no language: what the owner decides on when they press 已處理 */
  kept: string;
  /** Who the 警示 is about, as its kind's entry says: a transaction, account, job, deadline or month; null for the system. */
  ref: string | null;
  created_at: string;
}

export const isDeadlineAlert = (kind: string) => (DEADLINE_ALERTS as readonly string[]).includes(kind);

function severityOf(kind: AlertKind, given: Severity | undefined): Severity {
  const s = ALERT_KINDS[kind].severity;
  return s === "per_subject" ? (given ?? "warning") : s;
}

/** Opens a 警示, or refreshes the open one for the same kind and subject: latest message and severity, first created_at. */
async function upsert(db: D1Database, kind: AlertKind, ref: string | null, says: Value, severity: Severity) {
  const message = stored(says);
  const open = await db.prepare("SELECT id FROM alerts WHERE kind = ? AND ref IS ? AND resolved_at IS NULL").bind(kind, ref).first<{ id: string }>();
  if (open) {
    await db.prepare("UPDATE alerts SET message = ?, severity = ? WHERE id = ?").bind(message, severity, open.id).run();
    return;
  }
  await db.prepare("INSERT INTO alerts (id, kind, severity, message, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(ulid(), kind, severity, message, ref, nowIso()).run();
}

/** The condition holds for this subject now. */
export async function conditionHolds<K extends ConditionKind>(db: D1Database, kind: K, ref: Ref<K>, message: Value, ...severity: SeverityArg<K>): Promise<void> {
  await upsert(db, kind, ref, message, severityOf(kind, (severity as readonly Severity[])[0]));
}

/**
 * The condition begins to hold for these subjects (ref → message) with a write of the caller's: the statement for the
 * caller's batch, which runs when the one before it wrote (CHANGED_SQL). A 警示 already open stays as it is.
 */
export function conditionBegins<K extends SubjectConditionKind>(db: D1Database, kind: K, subjects: ReadonlyMap<string, Value>, ...severity: SeverityArg<K>): D1PreparedStatement {
  const rows = [...subjects].map(([ref, message]) => ({ id: ulid(), ref, message: stored(message) }));
  const given = (field: keyof (typeof rows)[number]) => `json_extract(given.value, '$.${field}')`;
  return db
    .prepare(
      `INSERT INTO alerts (id, kind, severity, message, ref, created_at)
       SELECT ${given("id")}, ?1, ?2, ${given("message")}, ${given("ref")}, ?3 FROM json_each(?4) AS given
       WHERE ${CHANGED_SQL} AND NOT EXISTS (SELECT 1 FROM alerts AS a WHERE a.kind = ?1 AND a.ref = ${given("ref")} AND a.resolved_at IS NULL)`,
    )
    .bind(kind, severityOf(kind, (severity as readonly Severity[])[0]), nowIso(), JSON.stringify(rows));
}

/** The condition no longer holds for this subject (or never did). */
export async function conditionEnded<K extends ConditionKind>(db: D1Database, kind: K, ref: Ref<K>): Promise<void> {
  await db.prepare("UPDATE alerts SET resolved_at = ? WHERE kind = ? AND ref IS ? AND resolved_at IS NULL").bind(nowIso(), kind, ref).run();
}

/**
 * Takes up what an open condition says is still to be done, once whoever began it has had their time (it is open since
 * before `before`). True for one caller: from then on it counts as begun now, so another that asks meanwhile gets false.
 */
export async function conditionTakenUp<K extends ConditionKind>(db: D1Database, kind: K, ref: Ref<K>, before: string): Promise<boolean> {
  const r = await db.prepare("UPDATE alerts SET created_at = ? WHERE kind = ? AND ref IS ? AND resolved_at IS NULL AND created_at < ?").bind(nowIso(), kind, ref, before).run();
  return r.meta.changes > 0;
}

/**
 * The condition holds for exactly these subjects (ref → message) and for no other: the ones already open are refreshed,
 * the new ones opened, and every other open 警示 of this kind resolved.
 */
export async function conditionHoldsOnlyFor<K extends SubjectConditionKind>(
  db: D1Database,
  kind: K,
  holding: ReadonlyMap<string, Value>,
  ...severity: SeverityArg<K>
): Promise<void> {
  await report(db, kind, holding, true, severityOf(kind, (severity as readonly Severity[])[0]));
}

/**
 * These subjects were checked, and only these: a message where the condition holds, null where it does not. The open
 * 警示 of a subject that was not checked stay as they are.
 */
export async function conditionChecked<K extends SubjectConditionKind>(
  db: D1Database,
  kind: K,
  checked: ReadonlyMap<string, Value | null>,
  ...severity: SeverityArg<K>
): Promise<void> {
  if (checked.size) await report(db, kind, checked, false, severityOf(kind, (severity as readonly Severity[])[0]));
}

/** One read of the open 警示 of a kind and one batch: refresh or open where a message is given, resolve where null (and, with endOthers, every subject not given). */
async function report(db: D1Database, kind: AlertKind, given: ReadonlyMap<string, Value | null>, endOthers: boolean, severity: Severity) {
  const { results: open } = await db.prepare("SELECT id, ref FROM alerts WHERE kind = ? AND resolved_at IS NULL").bind(kind).all<{ id: string; ref: string | null }>();
  const openId = new Map(open.map((a) => [a.ref, a.id]));
  const at = nowIso();
  const ends = open.filter((a) => (a.ref !== null && given.has(a.ref) ? given.get(a.ref) === null : endOthers));
  const stmts = ends.map((a) => db.prepare("UPDATE alerts SET resolved_at = ? WHERE id = ?").bind(at, a.id));
  for (const [ref, says] of given) {
    if (says === null) continue;
    const message = stored(says);
    const id = openId.get(ref);
    stmts.push(
      id
        ? db.prepare("UPDATE alerts SET message = ?, severity = ? WHERE id = ?").bind(message, severity, id)
        : db.prepare("INSERT INTO alerts (id, kind, severity, message, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(ulid(), kind, severity, message, ref, at),
    );
  }
  if (stmts.length) await db.batch(stmts);
}

/** Something happened that the owner should see. Reported again for the same subject while still open, it refreshes the open one. */
export async function eventHappened<K extends EventKind>(db: D1Database, kind: K, ref: Ref<K>, message: Value): Promise<void> {
  await upsert(db, kind, ref, message, severityOf(kind, undefined));
}

/**
 * The owner pressed 已處理: resolves this one and records it. Already resolved or unknown: does nothing and returns
 * false. Refused (409) when it says something else by now than the page did (`decidedOn`): there is more to look at.
 */
export async function resolveAlertById(db: D1Database, id: string, actor: Actor = "user", opts: CommitWith = {}): Promise<boolean> {
  const a = await db.prepare("SELECT message FROM alerts WHERE id = ? AND resolved_at IS NULL").bind(id).first<{ message: string }>();
  if (!a) return false;
  const statements = [
    db.prepare("UPDATE alerts SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL AND message = ?").bind(nowIso(), id, a.message),
    auditEntry(db, { actor, action: "resolve", entity: "alert", id, before: a }, { sql: CHANGED_SQL, binds: [] }),
  ];
  const changed = (results: D1Result[]) => (results[0]?.meta.changes ?? 0) > 0;
  return (await commitChange(db, { entity: "alert", statements, changed, now: a }, opts)) === "changed";
}

/** What an event asked the owner for has been done: its open 警示 for this subject ends, on record as the system's. */
export async function eventSettled<K extends EventKind>(db: D1Database, kind: K, ref: Ref<K>): Promise<void> {
  const open = await db.prepare("SELECT id FROM alerts WHERE kind = ? AND ref IS ? AND resolved_at IS NULL").bind(kind, ref).first<string>("id");
  if (open) await resolveAlertById(db, open, "system");
}

/** Whether a 警示 of this kind is open for this subject: the condition holds, or the event is not yet marked 已處理. */
export async function alertOpen<K extends AlertKind>(db: D1Database, kind: K, ref: Ref<K>): Promise<boolean> {
  return !!(await db.prepare("SELECT 1 AS x FROM alerts WHERE kind = ? AND ref IS ? AND resolved_at IS NULL").bind(kind, ref).first("x"));
}

/** Open 警示: errors first, then warnings, then info; the newest first within a severity. No kinds given: every kind. */
export async function openAlerts(db: D1Database, opts: { kinds?: readonly AlertKind[]; limit?: number } = {}): Promise<Alert[]> {
  const kinds = opts.kinds ?? [];
  const { results } = await db
    .prepare(
      `SELECT id, kind, severity, message, ref, created_at FROM alerts WHERE resolved_at IS NULL
       ${kinds.length ? `AND kind IN (${kinds.map(() => "?").join(",")})` : ""}
       ORDER BY CASE severity WHEN 'error' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, created_at DESC LIMIT ?`,
    )
    .bind(...kinds, opts.limit ?? 30)
    .all<Omit<Alert, "kept">>();
  return results.map((a) => ({ ...a, message: said(a.message), kept: a.message }));
}

/** The page where the owner deals with a 警示, from its kind's entry; null when there is none (or the kind is retired). */
export function alertTarget(a: { kind: string; ref: string | null }): AlertPage | null {
  const page = Object.hasOwn(ALERT_KINDS, a.kind) ? (ALERT_KINDS[a.kind as AlertKind] as KindSpec).page : null;
  if (page === "subject") return a.ref ? { href: `/transactions/${encodeURIComponent(a.ref)}`, label: msg("查看交易") } : null;
  return page;
}

/**
 * How many 警示 are warnings or errors (urgent), and whether one of them is worth a status email today (attention).
 * The 提醒事項 do not count for attention when they have their own email (skipDeadlines).
 */
export function triage(alerts: Pick<Alert, "kind" | "severity">[], skipDeadlines = false) {
  const urgent = alerts.filter((a) => a.severity !== "info");
  return { urgent: urgent.length, attention: urgent.some((a) => !(skipDeadlines && isDeadlineAlert(a.kind))) };
}
