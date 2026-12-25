// The audit log (audit_log): who did what to which thing, and what it was before and after, written in the same
// batch as the change it records. Actors, actions and entities are fixed lists, each with the name 紀錄 shows: a new
// one does not compile until it has a name.
//
// So is what an entry records. Each entity has a vocabulary (FIELDS): every field its entries record, with the label
// it reads under and how its value reads, or marked internal. An entry that records a field outside its entity's
// vocabulary does not compile, and the vocabularies of 設定, 會計科目, 提醒事項, 規則 and 交易 are keyed by the types
// their writers record, so a new setting or column does not compile until it has a label here. changeLines is how a
// change reads, on 紀錄 (src/pages/activity.tsx) and on the 交易 page's 修改紀錄 alike. A field is called what the form
// that fills it in calls it: test/audit.test.ts compares the two.
import { PRIMARY_AIS } from "../ai/providers";
import type { CategoryEdit } from "../categories";
import type { Deadline } from "../deadlines";
import { CATEGORY_LABEL, EMAIL_MODE_LABEL, KIND_LABEL, REPEAT_LABEL, REVIEW_LABEL, STATUS_LABEL, THEME_LABEL } from "../labels";
import { provenanceLabel } from "../ledger/provenance";
import type { ManualTxnInput } from "../ledger/write";
import { CONDITION_COLUMN_LABEL, DIRECTION_LABEL, MATCH_LABEL } from "../rule-conditions";
import type { RuleInput } from "../rules";
import { LANGS, labels, listOf, msg, named, said, say, toSay, type Label, type Lang, type Message, type Said } from "../i18n";
import type { Settings } from "../settings";
import { LedgerError, changedMeanwhile } from "./errors";
import { str, type Form } from "./form";
import { fmtDateTime, fmtMoney, nowIso, ulid } from "./util";

export type Actor = "user" | "system" | "ai";
export type Entity = "transaction" | "deadline" | "category" | "period" | "rule" | "settings" | "alert" | "system";
export type Action =
  | "create" | "update" | "delete" | "confirm" | "void" | "adjust" | "lock" | "unlock"
  | "complete" | "reopen" | "extend" | "categorize" | "receipt_add" | "receipt_delete"
  | "source_update" | "sync" | "resolve" | "reclassify" | "classify" | "activate" | "deactivate";

/**
 * How a field's value reads beyond plain text: a time (in Mountain time), a switch stored as true/false or 1/0
 * (是／否), a file path (never shortened), a text the system may have written (`ours`: in the language of now; whatever
 * is recorded there is written with stored(), src/i18n.ts), or a stored code, in the words the pages have for it. Money
 * needs no mark: a field whose name ends in _cents holds cents (AGENTS.md rule 5) and reads in dollars.
 */
type Reads = "time" | "yesno" | "whole" | "ours" | ((code: string) => string);
/** Recorded for tracing, not shown. */
const INTERNAL = null;
/** A field an entry records: the label it reads under, or a label and how its value reads, or INTERNAL. */
type Field = Said | { label: Said; reads: Reads } | typeof INTERNAL;
const time = (label: Label) => ({ label, reads: "time" }) as const;
const yesNo = (label: Label) => ({ label, reads: "yesno" }) as const;
const whole = (label: Label) => ({ label, reads: "whole" }) as const;
const ours = (label: Label) => ({ label, reads: "ours" }) as const;
const coded = (label: Said, words: Readonly<Record<string, Message>>) => ({ label, reads: (code: string) => named(words, code) }) as const;

/** A vocabulary with a field for every key of K (the type a writer records), and room for more. */
type Covers<K extends PropertyKey> = Record<K, Field> & Record<string, Field>;

// Each vocabulary is in the order its fields read.

/** A new setting is one line here: the compiler asks for it. */
const SETTINGS = {
  company_name: "公司名稱",
  /** Each by its own name, whatever the language of now */
  language: { label: "語言", reads: (code: string) => (Object.hasOwn(LANGS, code) ? LANGS[code as Lang] : code) },
  theme: coded("外觀", THEME_LABEL),
  owner_names: "你的姓名和個人帳戶名稱",
  large_amount_cents: "大額門檻",
  ai_provider: { label: "AI 分類、偵測續約和 AI 指令用哪一家的 AI", reads: (code: string) => (Object.hasOwn(PRIMARY_AIS, code) ? PRIMARY_AIS[code as Settings["ai_provider"]].name : code) },
  confidence_threshold: "AI 信心度門檻",
  ai_trust_min_confirmed: "確認幾筆後預先勾選「這個對象以後都這樣分」",
  formation_date: "公司成立日",
  reminder_days: "到期前幾天開始提醒",
  email_mode: coded("狀態信", EMAIL_MODE_LABEL),
  reminder_email: yesNo("提醒事項通知信"),
  archive_email: yesNo("關帳封存信"),
  backup_email: yesNo("每週備份信"),
} satisfies Covers<keyof Settings>;

const TRANSACTION = {
  account_id: "帳戶##一個",
  txn_date: "記帳日",
  amount_cents: "金額",
  payee: "對象",
  description: "描述",
  category_code: "分類",
  status: coded("狀態", STATUS_LABEL),
  review_status: coded("確認狀態", REVIEW_LABEL),
  note: "備註",
  reason: ours("原因"),
  by: { label: "分類來源", reads: provenanceLabel },
  confidence: "AI 信心度",
  hint: "補充說明",
  filename: "檔案",
  kept_at: whole("檔案保留在"),
  receipt: INTERNAL,
  sha256: INTERNAL,
  /** The two transactions of an adjustment: the 交易 page lists them under 相關交易. */
  entries: INTERNAL,
  /** Not recorded: what a page shows of the 交易's month (`changesSince`). */
  locked: yesNo("月份已關帳"),
} satisfies Covers<keyof ManualTxnInput>;

const RULE = {
  ...CONDITION_COLUMN_LABEL,
  payee_type: coded(CONDITION_COLUMN_LABEL.payee_type, MATCH_LABEL),
  desc_type: coded(CONDITION_COLUMN_LABEL.desc_type, MATCH_LABEL),
  direction: coded(CONDITION_COLUMN_LABEL.direction, DIRECTION_LABEL),
  category_code: "分類",
  priority: "優先順序",
  auto_confirm: yesNo("直接確認"),
  active: yesNo("啟用##狀態"),
  /** Where the change came from: GL code 對照, 待確認頁. */
  from: ours("來源"),
  // Entries written before migration 0013: one match field, and the amount bounds in cents as min / max.
  match_field: "比對欄位",
  match_type: "比對方式",
  match_value: "比對文字",
  min: "金額下限（美分）",
  max: "金額上限（美分）",
} satisfies Covers<keyof RuleInput>;

const CATEGORY = {
  name: ours("名稱"),
  kind: coded("類型", KIND_LABEL),
  description: ours("說明"),
  irs_ref: ours("IRS 對應"),
  always_review: yesNo("一律人工確認"),
  active: yesNo("啟用##狀態"),
  sort_order: "排序",
} satisfies Covers<keyof CategoryEdit | "kind">;

/** A deleted 提醒事項 records its whole row. */
const DEADLINE = {
  title: "項目",
  due_date: "到期日",
  category: coded("類別", CATEGORY_LABEL),
  repeat_months: coded("重複方式", REPEAT_LABEL),
  note: "說明",
  payee_norm: "偵測自交易對象",
  done_at: time("完成時間"),
  extended: yesNo("已延期"),
  id: INTERNAL,
  key: INTERNAL,
  kind: INTERNAL,
  repeat_yearly: INTERNAL,
  notified_level: INTERNAL,
  notified_at: INTERNAL,
  created_at: INTERNAL,
} satisfies Covers<keyof Deadline>;

const FIELDS = {
  transaction: TRANSACTION,
  deadline: DEADLINE,
  category: CATEGORY,
  period: { reason: "原因" },
  rule: RULE,
  settings: SETTINGS,
  alert: { message: ours("訊息") },
  system: {},
} satisfies Record<Entity, Record<string, Field>>;

/** What an entry about an entity records, before or after: fields of the entity's vocabulary. */
export type AuditFields<E extends Entity> = { [K in keyof (typeof FIELDS)[E]]?: unknown };

export type AuditEntry = {
  [E in Entity]: {
    actor: Actor;
    action: Action;
    entity: E;
    /** The thing's ID (a transaction's, a 規則's, a month…) */
    id: string;
    before?: AuditFields<E>;
    after?: AuditFields<E>;
  };
}[Entity];

/**
 * The statement of one audit entry, for the same batch as the write it records: both succeed or neither does. `when`:
 * written only if this SQL condition holds as the batch runs (constants; its `?` bound by `binds`).
 */
export function auditEntry(db: D1Database, e: AuditEntry, when?: { sql: string; binds: unknown[] }): D1PreparedStatement {
  const json = (v: unknown) => (v == null ? null : JSON.stringify(v));
  const values = [ulid(), nowIso(), e.actor, e.action, e.entity, e.id, json(e.before), json(e.after)];
  const insert = "INSERT INTO audit_log (id, at, actor, action, entity, entity_id, before_json, after_json)";
  if (!when) return db.prepare(`${insert} VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(...values);
  return db.prepare(`${insert} SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${when.sql}`).bind(...values, ...when.binds);
}

/**
 * The tables a guarded change writes, the column that names a row, and how a refusal names the thing, by the entity
 * their audit entries name. Constants (rule 6). A change to a 交易 is built here but only ever from
 * src/ledger/write.ts (AGENTS.md rule 1), and only a 提醒事項 and a 規則 are deleted through one.
 */
const GUARDED_TABLE = {
  transaction: { table: "transactions", key: "id", name: "這筆交易" },
  deadline: { table: "deadlines", key: "id", name: "這個提醒事項" },
  category: { table: "categories", key: "code", name: "這個會計科目" },
  rule: { table: "rules", key: "id", name: "這條規則" },
} as const satisfies Record<string, { table: string; key: string; name: Label }>;
export type GuardedEntity = keyof typeof GUARDED_TABLE;
/** What a commit is about: a row of a guarded table, the settings (src/settings.ts, one row per setting) or a 警示 (src/alerts.ts). */
type CommittedEntity = GuardedEntity | "settings" | "alert";
const NAMED: Record<CommittedEntity, { name: Label }> = { ...GUARDED_TABLE, settings: { name: "設定##主詞" }, alert: { name: "這個警示" } };

/**
 * One side of a guarded change's audit entry: the values given, or fields read from the row as the batch runs
 * (`fromRow`: columns read under their own names, or field → column). Column names are constants (rule 6).
 */
type GuardedSide<E extends GuardedEntity> =
  | AuditFields<E>
  | { fromRow: readonly (keyof AuditFields<E> & string)[] | { [K in keyof AuditFields<E>]?: string } };

export interface GuardedChange<E extends GuardedEntity> {
  entity: E;
  /** The row's id (a 會計科目's code) */
  id: string;
  /**
   * The state the change was decided on, as an SQL condition on the row (constants; its `?` bound by `binds`). The
   * audit entries, `before` and the change all hold it.
   */
  guard: string;
  binds?: unknown[];
  /** Statements that run before the change, under the guard they state themselves (a 提醒事項's next period). */
  before?: D1PreparedStatement[];
  /**
   * What `before` writes changes what `guard` reads (a 調整's rows, the effective 分類), so the change is not judged by it
   * again: it runs when the last of `before` wrote. Each of them runs when the one before it did (`CHANGED_SQL`), and
   * the first when the audit entry was written, under the guard; so it needs exactly one.
   */
  chained?: boolean;
  /** The change: an UPDATE's `SET` list (its `?` bound by `setBinds`), or null to DELETE the row (a 提醒事項 or a 規則 only). */
  set: E extends "deadline" | "rule" ? string | null : string;
  setBinds?: unknown[];
  /** Its audit entries, each written exactly when the row changes. */
  audit: GuardedAuditEntry<E> | GuardedAuditEntry<E>[];
}
interface GuardedAuditEntry<E extends GuardedEntity> {
  actor: Actor;
  action: Action;
  before?: GuardedSide<E>;
  after?: GuardedSide<E>;
}

function sideSql<E extends GuardedEntity>(s: GuardedSide<E> | undefined): { sql: string; binds: unknown[] } {
  if (s === undefined) return { sql: "NULL", binds: [] };
  if (!("fromRow" in s)) return { sql: "?", binds: [JSON.stringify(s)] };
  const pairs: [string, string][] = Array.isArray(s.fromRow) ? s.fromRow.map((c: string) => [c, c]) : Object.entries(s.fromRow as Record<string, string>);
  return { sql: `json_object(${pairs.map(([field, col]) => `'${field}', ${col}`).join(", ")})`, binds: [] };
}

/**
 * An audit entry about row `id`, written only if the row exists and meets `guard` as the batch runs, its `fromRow`
 * fields read from the row at that moment. guardedChange's entries; also a new row's entry, read as it was written.
 */
export function rowAudit<E extends GuardedEntity>(db: D1Database, at: { entity: E; id: string; guard?: string; binds?: unknown[] }, e: GuardedAuditEntry<E>): D1PreparedStatement {
  const [before, after] = [sideSql(e.before), sideSql(e.after)];
  const { table, key } = GUARDED_TABLE[at.entity];
  return db
    .prepare(
      `INSERT INTO audit_log (id, at, actor, action, entity, entity_id, before_json, after_json)
       SELECT ?, ?, ?, ?, '${at.entity}', ${key}, ${before.sql}, ${after.sql} FROM ${table} WHERE ${key} = ? AND (${at.guard ?? "1"})`,
    )
    .bind(ulid(), nowIso(), e.actor, e.action, ...before.binds, ...after.binds, at.id, ...(at.binds ?? []));
}

/**
 * A write's statements, for `commitChange`, and whether it wrote, read from the results of the batch they start. No
 * statements: there is nothing to change.
 */
export interface GuardedStatements {
  entity: CommittedEntity;
  statements: D1PreparedStatement[];
  changed: (results: D1Result[]) => boolean;
  /** The thing as it is before the write, as a page shows it, by its audit vocabulary: what `decidedOn` is judged by. */
  now?: Record<string, unknown>;
}

/** A write that changes nothing: what `asReadChange` builds when every value is as read. */
export const nothingToChange = (entity: CommittedEntity): GuardedStatements => ({ entity, statements: [], changed: () => false });

/** A write that adds rows (and their audit entries): it writes whenever its batch commits. `now`: the thing they are about, when there is one. */
export const newRows = (entity: CommittedEntity, statements: D1PreparedStatement[], now?: Record<string, unknown>): GuardedStatements => ({ entity, statements, changed: () => true, now });

/**
 * A change to one row that holds the state it was decided on, with audit entries that exist exactly when the row
 * changed. Two writers that decided on the same state both build it; the first batch changes the row, so the second
 * finds its guard false and writes nothing, not its audit entries either.
 *
 * Returns the statements, for `commitChange`, and `changed`, which reads from that batch's results whether the row
 * changed. The audit entries come first, so they read the row as it was; the change comes last.
 */
export function guardedChange<E extends GuardedEntity>(db: D1Database, c: GuardedChange<E>): GuardedStatements {
  if (c.set === null && c.entity !== "deadline" && c.entity !== "rule") throw new Error("guardedChange: only a deadline or a rule is deleted (a transaction never is)");
  const { table, key } = GUARDED_TABLE[c.entity];
  const where = `${key} = ? AND (${c.chained ? CHANGED_SQL : c.guard})`;
  const binds = [c.id, ...(c.chained ? [] : (c.binds ?? []))];
  const change =
    c.set === null
      ? db.prepare(`DELETE FROM ${table} WHERE ${where}`).bind(...binds)
      : db.prepare(`UPDATE ${table} SET ${c.set} WHERE ${where}`).bind(...(c.setBinds ?? []), ...binds);
  const audits = (Array.isArray(c.audit) ? c.audit : [c.audit]).map((e) => rowAudit(db, c, e));
  const statements = [...audits, ...(c.before ?? []), change];
  return { entity: c.entity, statements, changed: (results) => (results[statements.length - 1]?.meta.changes ?? 0) > 0 };
}

/** A change to one row decided on the row as it was read: what `asReadChange` takes. */
export interface AsReadChange<E extends GuardedEntity, R extends object> {
  entity: E;
  id: string;
  /** The row as the caller read it. */
  read: R;
  /** What a page shows of it where that is not the column of the same name (a 交易's effective 分類). */
  shows?: Record<string, unknown>;
  /**
   * The columns the change holds as read: it is written only if each is still `read`'s value when the batch runs. The
   * columns `next` may set are among them. Constants (rule 6).
   */
  holds: readonly (keyof R & string)[];
  /** More of the state it was decided on, beyond the row's own columns (an SQL condition on the row; constants). */
  guard?: string;
  binds?: unknown[];
  /** The new values: each column of `holds` whose value here differs from `read` is set, and recorded before and after. */
  next: Partial<R>;
  /** Set besides, with the change, and not recorded (`updated_at = ?`…; constants, its `?` bound by `alsoBinds`). */
  also?: string;
  alsoBinds?: unknown[];
  /** Its audit entry: the changed columns' values as read and as set, with `after`'s fields added to the new side. */
  audit: { actor: Actor; action: Action; after?: AuditFields<E> };
}

/**
 * The change to one row as it was read: its guard (every column it holds as read), its SET list and the audit entry's
 * before and after, of the changed columns only. When no column changes, there is nothing to change: no statements
 * (`nothingToChange`), and `commitChange` writes nothing.
 */
export function asReadChange<E extends GuardedEntity, R extends object>(db: D1Database, c: AsReadChange<E, R>): GuardedStatements {
  const read = c.read as Record<string, unknown>;
  const next = c.next as Record<string, unknown>;
  const changed = c.holds.filter((k) => next[k] !== undefined && next[k] !== read[k]);
  if (!changed.length) return nothingToChange(c.entity);
  const before = Object.fromEntries(changed.map((k) => [k, read[k]]));
  const after = { ...Object.fromEntries(changed.map((k) => [k, next[k]])), ...c.audit.after };
  const change = guardedChange(db, {
    entity: c.entity,
    id: c.id,
    guard: [...c.holds.map((k) => `${k} IS ?`), ...(c.guard ? [`(${c.guard})`] : [])].join(" AND "),
    binds: [...c.holds.map((k) => read[k]), ...(c.binds ?? [])],
    set: [...changed.map((k) => `${k} = ?`), ...(c.also ? [c.also] : [])].join(", ") as GuardedChange<E>["set"],
    setBinds: [...changed.map((k) => next[k]), ...(c.alsoBinds ?? [])],
    audit: { actor: c.audit.actor, action: c.audit.action, before: before as AuditFields<E>, after: after as AuditFields<E> },
  });
  return { ...change, now: { ...read, ...c.shows } };
}

/**
 * SQL condition for each of a caller's own statements (`commitWith`): true only when the statement before it wrote a
 * row. `changes()` is the last INSERT, UPDATE or DELETE's: for the first of them, the write's, which `commitChange`
 * always puts right before them; for each next one, the one before it.
 */
export const CHANGED_SQL = "changes() > 0";

/** What the owner decided on, as their page showed it: fields of the thing's audit vocabulary. */
export type DecidedOn = Record<string, unknown>;

/** What a caller adds to a write: what it was decided on, and statements of its own to commit together with it. */
export interface CommitWith {
  /**
   * What the owner's page showed of the thing (`shownBy`): a change to one that is no longer so is refused (409), saying
   * what changed, with nothing written. Asked only when there is something to change: what is already as decided needs
   * nothing, whatever changed on the way there.
   */
  decidedOn?: DecidedOn;
  /**
   * Committed in the same batch right after the write (a 收據 row needs its 交易): the AI 指令 claims its 提案 there,
   * and the Stripe deposits record that one was put right. They must not commit without the write, so each reads
   * `CHANGED_SQL`. A write given any that does not change its row is refused (409), with nothing written: a caller
   * learns from the answer alone that its statements landed.
   */
  commitWith?: D1PreparedStatement[];
}

/**
 * What a commit answers: the write changed its row; the row was no longer as read when the batch ran
 * (`changed_meanwhile`, nothing written); there was nothing to change (nothing written).
 */
export type Outcome = "changed" | "changed_meanwhile" | "nothing_to_change";

export interface CommitOptions extends CommitWith {
  /** Changed meanwhile is a refusal (409) even without statements of the caller's: the owner's writes. */
  refuseMeanwhile?: boolean;
  /** The refusal when the row changed meanwhile, if not the usual `changedMeanwhile`. */
  meanwhile?: LedgerError;
}

/**
 * The one way a write commits: its statements, then the caller's own (`commitWith`) right after them, in one batch,
 * and one answer (`Outcome`). Nothing to change writes nothing. A change to a thing that is not as it was `decidedOn` is
 * refused (409). With statements of the caller's, any answer but `changed` is refused too: `…已經是這樣了，沒有變更`, or
 * changed meanwhile (`opts.meanwhile`, or `changedMeanwhile`), as it is without them for an owner's write that asks
 * (`refuseMeanwhile`).
 */
export async function commitChange(db: D1Database, g: GuardedStatements, opts: CommitOptions = {}): Promise<Outcome> {
  const own = opts.commitWith ?? [];
  const { name } = NAMED[g.entity];
  if (!g.statements.length) {
    if (own.length) throw new LedgerError(msg("{what}已經是這樣了，沒有變更", { what: msg(name) }), 409);
    return "nothing_to_change";
  }
  const stale = changedSince(g.entity, opts.decidedOn ?? {}, g.now ?? {});
  if (stale) throw stale;
  if (g.changed(await db.batch([...g.statements, ...own]))) return "changed";
  if (own.length || opts.refuseMeanwhile) throw opts.meanwhile ?? changedMeanwhile(name);
  return "changed_meanwhile";
}

/** The form field a `Send` carries what its page showed in (`shown`, src/views/send.tsx). */
export const SHOWN = "shown";

/** What the owner decided on, as the form carried it back: nothing from a page opened before its forms did. */
export const shownBy = (b: Form): Record<string, unknown> => fields(str(b[SHOWN])) ?? {};

/** What of a thing is not as it `was` any more, in words, by the fields both name (`changeLines`); empty when it is the same. */
export function changesSince(entity: CommittedEntity, was: DecidedOn, now: Record<string, unknown>): string[] {
  const names = Object.keys(was).filter((k) => Object.hasOwn(now, k));
  const of = (side: Record<string, unknown>) => JSON.stringify(Object.fromEntries(names.map((k) => [k, side[k]])));
  return of(was) === of(now) ? [] : changeLines({ entity, before_json: of(was), after_json: of(now) }, { short: true });
}

/**
 * Why a decision on a thing as it `was` is not taken now that it is as `now`: a page left open must not decide on what
 * it never showed (an amount the sync changed, a 分類 another tab gave it). A 409 that says what changed; null when it is
 * the same.
 */
export function changedSince(entity: CommittedEntity, was: DecidedOn, now: Record<string, unknown>): LedgerError | null {
  const changes = changesSince(entity, was, now);
  return changes.length ? changedMeanwhile(NAMED[entity].name, changes) : null;
}

/** Writes one audit entry on its own (when no other write goes with it). */
export const recordAudit = (db: D1Database, e: AuditEntry) => auditEntry(db, e).run();

export interface AuditRow {
  id: string;
  at: string;
  actor: string;
  action: string;
  entity: string;
  entity_id: string;
  before_json: string | null;
  after_json: string | null;
}

/** The entries about one thing, newest first (in write order within the same millisecond). */
export async function auditHistory(db: D1Database, entity: Entity, id: string, limit = 50): Promise<AuditRow[]> {
  const { results } = await db.prepare("SELECT * FROM audit_log WHERE entity = ? AND entity_id = ? ORDER BY at DESC, rowid DESC LIMIT ?").bind(entity, id, limit).all<AuditRow>();
  return results;
}

export const ACTOR_LABEL = labels<Actor>({ user: "你", system: "系統", ai: "AI" });
// Each has a note for what it is here: in English 新增 is Add on a button, and Added in 紀錄
const ACTION_LABEL = labels<Action>({
  create: "新增##紀錄", update: "修改##紀錄", delete: "刪除##紀錄", confirm: "確認##紀錄", void: "作廢##紀錄", adjust: "調整##紀錄", lock: "關帳##紀錄", unlock: "解除關帳##紀錄",
  complete: "完成##紀錄", reopen: "重新打開##紀錄", extend: "延期##紀錄", categorize: "改類別##紀錄", receipt_add: "上傳收據##紀錄", receipt_delete: "刪除收據##紀錄",
  source_update: "銀行更新", sync: "按下立刻同步", resolve: "解除##紀錄", reclassify: "請 AI 重新分類##紀錄", classify: "自動分類##紀錄",
  activate: "啟用##紀錄", deactivate: "停用##紀錄",
});
const ENTITY_LABEL: Record<Entity, Message | null> = {
  transaction: msg("交易##一筆"), deadline: msg("提醒事項##一件"), category: msg("科目##一個"), period: msg("月份##一個"), rule: msg("規則##一條"), settings: msg("設定##紀錄"), alert: msg("警示##一則"), system: null,
};
/** The actions whose words name what they were done with already */
const WHOLE_ACTIONS: ReadonlySet<string> = new Set<Action>(["receipt_add", "receipt_delete"]);

/** What was done, for 紀錄: 「修改規則」. On the page of the thing itself, without an entity: 「修改」 */
export function actionInWords(action: string, entity?: string): string {
  const done = named(ACTION_LABEL, action);
  const thing = entity === undefined || WHOLE_ACTIONS.has(action) ? "" : named(ENTITY_LABEL, entity);
  return thing ? say("{action}{thing}", { action: done, thing }) : done;
}

const isEmpty = (v: unknown) => v == null || v === "" || (Array.isArray(v) && v.length === 0);
const text = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

function valueText(key: string, reads: Reads | null, v: unknown): string {
  if (isEmpty(v)) return say("（空）");
  if (key.endsWith("_cents") && typeof v === "number") return fmtMoney(v);
  if (reads === "yesno") return v ? say("是") : say("否");
  if (reads === "time" && typeof v === "string") return fmtDateTime(v) ?? v;
  if (reads === "ours") return said(text(v));
  if (typeof reads === "function") return reads(text(v));
  return Array.isArray(v) ? say(listOf(v.map(text))) : text(v);
}

/** How long a value may be in a list (LineOptions.short). */
const SHORT = 60;
const cut = (s: string, from = 0) => `${from ? "…" : ""}${s.slice(from, from + SHORT)}${s.length > from + SHORT ? "…" : ""}`;
/** The two sides of a change, cut from their start; from just before they part when that reads the same. */
function cutBoth(was: string, is: string): [string, string] {
  if (cut(was) !== cut(is)) return [cut(was), cut(is)];
  let parts = 0;
  while (parts < was.length && was[parts] === is[parts]) parts++;
  const from = Math.max(0, parts - 10);
  return [cut(was, from), cut(is, from)];
}

export interface LineOptions {
  /** For a list (紀錄): a value longer than 60 characters is cut, except a file's path, which is needed whole to find it. */
  short?: boolean;
}

const fields = (json: string | null): Record<string, unknown> | null => {
  if (!json) return null;
  try {
    const v: unknown = JSON.parse(json);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/**
 * How a change reads: one line per field, e.g. 金額上限：$50.00 → $60.00, in the order of the entity's vocabulary.
 * A field recorded on both sides reads as before → after, and is left out when it kept its value; a field on one
 * side only (a 新增, a 刪除, a reason given with the change) reads as its value, and is left out when empty.
 * Internal fields are left out. A key no vocabulary has (an entry older than the code reading it, an entity it does
 * not know) comes last, under its own name. Values read in full unless opts.short asks for a list's length.
 */
export function changeLines(row: Pick<AuditRow, "entity" | "before_json" | "after_json">, opts: LineOptions = {}): string[] {
  const short = opts.short ?? false;
  const before = fields(row.before_json);
  const after = fields(row.after_json);
  const vocabulary: Record<string, Field> = Object.hasOwn(FIELDS, row.entity) ? FIELDS[row.entity as Entity] : {};
  const has = (side: Record<string, unknown> | null, k: string): side is Record<string, unknown> => side != null && Object.hasOwn(side, k);
  const lines: string[] = [];
  for (const k of new Set([...Object.keys(vocabulary), ...Object.keys(after ?? {}), ...Object.keys(before ?? {})])) {
    const field: Field | undefined = Object.hasOwn(vocabulary, k) ? vocabulary[k] : undefined;
    if (field === INTERNAL) continue;
    const [name, reads] = field === undefined ? [k, null] : typeof field === "object" && "reads" in field ? [toSay(field.label), field.reads] : [toSay(field), null];
    const cuts = short && reads !== "whole";
    if (has(before, k) && has(after, k)) {
      if (JSON.stringify(before[k]) === JSON.stringify(after[k])) continue;
      const sides: [string, string] = [valueText(k, reads, before[k]), valueText(k, reads, after[k])];
      const [was, is] = cuts ? cutBoth(...sides) : sides;
      lines.push(say("{name}：{before} → {after}", { name, before: was, after: is }));
    } else {
      const v = has(after, k) ? after[k] : has(before, k) ? before[k] : undefined;
      if (isEmpty(v)) continue;
      const value = valueText(k, reads, v);
      lines.push(say("{name}：{value}", { name, value: cuts ? cut(value) : value }));
    }
  }
  return lines;
}
