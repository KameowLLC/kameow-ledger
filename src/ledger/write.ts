// 所有對交易的寫入都經過這個檔案：去重、關帳檢查、修改紀錄。
import { CHANGED_SQL, asReadChange, auditEntry, commitChange, guardedChange, newRows, type CommitWith, type GuardedChange, type GuardedStatements } from "../lib/audit";
import { UNCATEGORIZED, ownerReviewStatus } from "../category-roles";
import { msg, said, say, stored, type Label, type Message } from "../i18n";
import type { Category } from "../categories";
import { eventHappened, eventSettled } from "../alerts";
import { STATUS_LABEL } from "../labels";
import { LedgerError, allOf, changedMeanwhile } from "../lib/errors";
import { acceptsManualTxns, getAccount } from "./accounts";
import { assertOpen, isLocked as isLockedDb, lockedError, lockedFlagSql, openPeriodSql } from "./periods";
import { effectiveCategorySql, ownTxnSql } from "./readings";
import { bizDate, fmtMoney, isDay, normalizeDay, normPayee, nowIso, periodOf, ulid } from "../lib/util";
import { choiceField, dayField, moneyField, pickField, readForm, textField, type Form } from "../lib/form";
import { carriesSalesTax } from "../sync/stripe-facts";
import { classifiedBy, isAi, type ClassifiedBy } from "./provenance";

/** A row of `transactions`, as this file writes it and everything else reads it. */
export interface Txn {
  id: string;
  account_id: string;
  source: "mercury" | "manual" | "stripe";
  external_id: string | null;
  txn_date: string;
  source_date: string;
  source_ts: string | null;
  amount_cents: number;
  payee_raw: string | null;
  payee_norm: string | null;
  description: string | null;
  category_code: string;
  status: "pending" | "posted" | "void";
  review_status: "auto" | "needs_review" | "confirmed";
  /** Who filed the 分類 (src/ledger/provenance.ts); null: nobody has */
  classified_by: ClassifiedBy | null;
  ai_confidence: number | null;
  ai_reason: string | null;
  ai_attempts: number;
  linked_txn_id: string | null;
  adjusts_txn_id: string | null;
  note: string | null;
  raw_json: string | null;
  created_at: string;
  updated_at: string;
  updated_by: string;
}

/** One 交易's row by id, or null. Its own columns only: `txnStateSql` adds the effective 分類 and whether it is locked. */
export const getTxn = (db: D1Database, id: string) => db.prepare("SELECT * FROM transactions WHERE id = ?").bind(id).first<Txn>();

export interface SourceTxn {
  source: "mercury" | "stripe";
  external_id: string;
  account_id: string;
  status: "pending" | "posted" | "void";
  /** 來源的日期（已換算成懷俄明州時間） */
  date: string;
  source_ts: string | null;
  amount_cents: number;
  payee_raw: string | null;
  description: string | null;
  raw_json: string | null;
}

export interface UpsertOpts {
  today?: string;
  /** The closed months, read once for a whole run, to save a query per 交易; without it they are read here */
  locked?: Set<string>;
  /** The 交易 (ids) a closed month keeps a change of the source out of, read once likewise: their locked_change 警示 is open */
  keptOut?: Set<string>;
  /** Its row as already read (null: there was none); without it, it is read here */
  existing?: Txn | null;
}

export interface UpsertResult {
  id: string;
  outcome: "inserted" | "updated" | "unchanged" | "blocked";
  /** 這次寫入讓交易第一次變成已入帳，呼叫端要接著送去分類 */
  becamePosted: boolean;
}

/**
 * The ledger's rows of these source 交易, by external id: the one place they are looked up. One query however many ids
 * there are (D1 binds at most 100 values to a statement, so the ids go as one JSON array).
 */
export async function sourceTxnsByExternalId(db: D1Database, source: SourceTxn["source"], externalIds: string[]): Promise<Map<string, Txn>> {
  if (!externalIds.length) return new Map();
  const { results } = await db
    .prepare("SELECT * FROM transactions WHERE source = ? AND external_id IN (SELECT value FROM json_each(?))")
    .bind(source, JSON.stringify(externalIds))
    .all<Txn>();
  return new Map(results.map((t) => [t.external_id!, t]));
}

/** How the writing of a source's 交易 is decided: today, and whether a day is in a closed month. */
interface SourceWrite extends Pick<UpsertOpts, "keptOut"> {
  today: string;
  isLocked: (day: string) => Promise<boolean>;
}

/** How many times a source's 交易 is decided again when its row keeps changing meanwhile, before giving up. */
const SOURCE_TRIES = 5;

/**
 * Records one 交易 as its source reports it, or changes the row it already has.
 * - (source, external_id) names it, so it is recorded once, whoever records it first: the sync or the webhook.
 * - A 已入帳 交易 in a closed month does not change: a 警示 says what the source wanted, until a sync after 解除關帳 writes it.
 * - One newly 已入帳 whose day is in a closed month is recorded today, its own day kept in `source_date`.
 * - What the owner decided stays: its 分類, its 備註, its 確認. A new amount asks for the 確認 again, and one that passed
 *   without it (自動) now waits for it; a 警示 says so. One a 調整 moved to another 分類 stays under that one
 *   (`changeSourceTxn`).
 * It is decided on the row as it was read (`opts.existing`, read for a whole page of the listing) and written only if
 * the row and its month are still so: what changed meanwhile (the owner confirmed it, the webhook recorded it, its month
 * was closed) is read, and it is decided again.
 */
export async function upsertSourceTxn(db: D1Database, t: SourceTxn, opts: UpsertOpts = {}): Promise<UpsertResult> {
  if (normalizeDay(t.date) !== t.date) throw new LedgerError(msg("交易日期格式不對：{date}", { date: t.date }));
  const today = opts.today ?? bizDate();
  const read = async () => (await sourceTxnsByExternalId(db, t.source, [t.external_id])).get(t.external_id) ?? null;
  const { keptOut } = opts;
  let existing = opts.existing !== undefined ? opts.existing : await read();
  let isLocked: SourceWrite["isLocked"] = async (day) => (opts.locked ? opts.locked.has(periodOf(day)) : isLockedDb(db, periodOf(day)));
  for (let i = 0; i < SOURCE_TRIES; i++) {
    const r = existing ? await changeSourceTxn(db, t, existing, { today, isLocked, keptOut }) : await insertSourceTxn(db, t, { today, isLocked });
    if (r) return r;
    existing = await read();
    isLocked = (day) => isLockedDb(db, periodOf(day));
  }
  throw changedMeanwhile("這筆交易");
}

/** The day a source's 交易 is booked on: its own, or today when it is 已入帳 and its own is in a closed month (`late`). */
async function bookDay(t: SourceTxn, at: SourceWrite): Promise<{ date: string; late: boolean }> {
  const late = t.status === "posted" && (await at.isLocked(t.date));
  return { date: late ? at.today : t.date, late };
}
const lateArrival = (db: D1Database, id: string, t: SourceTxn, today: string) =>
  eventHappened(db, "late_arrival", id, msg("交易 {payee} {amount} 的原始日期 {date} 所在月份已關帳，改記在 {today}。", { payee: t.payee_raw || msg("（無對象）"), amount: fmtMoney(t.amount_cents), date: t.date, today }));

/** A 交易 the ledger did not have; null, with nothing written, when it has it by now, or its month was closed since. */
async function insertSourceTxn(db: D1Database, t: SourceTxn, at: SourceWrite): Promise<UpsertResult | null> {
  const id = ulid();
  const now = nowIso();
  const posted = t.status === "posted";
  const { date, late } = await bookDay(t, at);
  const r = await db
    .prepare(
      `INSERT INTO transactions (id, account_id, source, external_id, txn_date, source_date, source_ts, amount_cents,
         payee_raw, payee_norm, description, category_code, status, review_status, raw_json, created_at, updated_at, updated_by)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '${UNCATEGORIZED}', ?, ?, ?, ?, ?, 'system'
       WHERE NOT EXISTS (SELECT 1 FROM transactions WHERE source = ? AND external_id = ?) AND (? OR ${openPeriodSql("?")})`,
    )
    .bind(id, t.account_id, t.source, t.external_id, date, t.date, t.source_ts, t.amount_cents, t.payee_raw, normPayee(t.payee_raw), t.description,
      t.status, posted ? "needs_review" : "auto", t.raw_json, now, now, t.source, t.external_id, posted ? 0 : 1, date)
    .run();
  if (!r.meta.changes) return null;
  if (late) await lateArrival(db, id, t, at.today);
  return { id, outcome: "inserted", becamePosted: posted };
}

/** What a source's change is decided on, held as read: what it may set, and what the owner may have decided meanwhile. */
const SOURCE_HOLDS = ["status", "amount_cents", "txn_date", "source_date", "payee_raw", "description", "category_code", "review_status", "classified_by"] as const satisfies (keyof Txn)[];

/** A 調整 of a 交易: the day it is dated, and the 會計科目 it took the amount out of and booked it in. */
interface Adjustment {
  day: string;
  from: string;
  to: string;
}

/** The 調整 of a 交易 as its rows stand: how many rows there are, and the 調整 not taken back, the latest first. */
async function adjustmentsOf(db: D1Database, id: string): Promise<{ rows: number; standing: Adjustment[] }> {
  const { results } = await db
    .prepare("SELECT txn_date, category_code, updated_by FROM transactions WHERE adjusts_txn_id = ? ORDER BY created_at, rowid")
    .bind(id)
    .all<Pick<Txn, "txn_date" | "category_code" | "updated_by">>();
  // The system takes back all there are at once, so what stands is what the owner recorded since. A 調整's two rows are
  // written one after the other: the reversal, then the rebook.
  const standing: Adjustment[] = [];
  for (let i = results.length - 2; i >= 0 && results[i].updated_by === "user"; i -= 2) {
    standing.push({ day: results[i].txn_date, from: results[i].category_code, to: results[i + 1].category_code });
  }
  return { rows: results.length, standing };
}

/**
 * The source's change to a 交易 the ledger has; null, with nothing written, when the row or its month is no longer as
 * read. A 調整 is only for a closed month, so when the source changes the amount or the status of one that was adjusted,
 * its month open again, each 調整 is taken back (another pair: 調整 rows are added, never changed) and the 交易 is booked
 * in the 分類 they left it in. Left as they were, the 調整's rows would no longer be the 交易's amount: it would count in
 * part under each 分類, and no 調整 could correct it any more. Each is taken back on the day it is dated, so that its
 * month, and its tax year, are as if it had not been made; one in a closed month, which does not change, today.
 */
async function changeSourceTxn(db: D1Database, t: SourceTxn, existing: Txn, at: SourceWrite): Promise<UpsertResult | null> {
  const { id } = existing;
  const wasPosted = existing.status === "posted";
  // An answer from before it was posted: the webhook recorded it between the sync's page and here
  if (wasPosted && t.status === "pending") return { id, outcome: "unchanged", becamePosted: false };
  const changedMoney = existing.amount_cents !== t.amount_cents || existing.status !== t.status;
  /** The source says what the books have: a change of its a closed month kept out before is not asked for any more */
  const unchanged = async (): Promise<UpsertResult> => {
    if (wasPosted && (!at.keptOut || at.keptOut.has(id))) await eventSettled(db, "locked_change", id);
    return { id, outcome: "unchanged", becamePosted: false };
  };
  if (wasPosted && (await at.isLocked(existing.txn_date))) {
    if (!changedMoney) return unchanged();
    await eventHappened(db, "locked_change", id, msg("來源想修改已關帳的交易（{date} {payee}）：金額 {amount} → {newAmount}，狀態 {status} → {newStatus}。沒有寫入；請解除關帳後重新同步。", {
      date: existing.txn_date, payee: existing.payee_raw || msg("（無對象）"), amount: fmtMoney(existing.amount_cents), newAmount: fmtMoney(t.amount_cents),
      status: STATUS_LABEL[existing.status], newStatus: STATUS_LABEL[t.status],
    }));
    return { id, outcome: "blocked", becamePosted: false };
  }

  const becamePosted = !wasPosted && t.status === "posted";
  const { date, late } = wasPosted ? { date: existing.txn_date, late: false } : await bookDay(t, at);
  if (!changedMoney && date === existing.txn_date && existing.payee_raw === t.payee_raw && existing.description === t.description && existing.source_date === t.date) return unchanged();

  /** Its 調整, when this change touches what their rows add up to, and the 分類 they left it in */
  const adjusted = wasPosted && changedMoney ? await adjustmentsOf(db, id) : null;
  const standing = adjusted?.standing ?? [];
  const movedTo = standing[0]?.to ?? null;
  const amountChanged = existing.amount_cents !== t.amount_cents;
  // Confirmed by the owner, or by the 調整 they recorded
  const amountChangedAfterConfirm = amountChanged && (existing.review_status === "confirmed" || !!movedTo);
  const passedBefore = amountChanged && existing.review_status === "auto" && wasPosted && !movedTo;
  const review = amountChangedAfterConfirm || (wasPosted && amountChanged) || (becamePosted && !existing.classified_by) ? "needs_review" : existing.review_status;

  const now = nowIso();
  const takenBack: { day: string; ids: string[]; statements: D1PreparedStatement[] }[] = [];
  for (const a of standing) {
    const day = (await at.isLocked(a.day)) ? at.today : a.day;
    const reason = say("來源改了這筆交易，月份已重新打開：沖回之前的調整，直接記在 {code}", { code: standing[0].to });
    takenBack.push({ day, ...adjustmentPair(db, existing, a.to, a.from, { day, reason, by: "system", when: CHANGED_SQL }) });
  }
  const recorded = (row: Pick<Txn, "status" | "amount_cents" | "txn_date" | "review_status" | "category_code">) => ({
    status: row.status, amount_cents: row.amount_cents, txn_date: row.txn_date,
    ...(review !== existing.review_status ? { review_status: row.review_status } : {}),
    ...(movedTo ? { category_code: row.category_code } : {}),
  });
  const g = guardedChange(db, {
    entity: "transaction",
    id,
    guard: [
      ...SOURCE_HOLDS.map((k) => `${k} IS ?`),
      `(status != 'posted' OR ${openPeriodSql()})`,
      `(? OR ${openPeriodSql("?")})`,
      // No 調整 was recorded meanwhile, and no month one is taken back in was closed
      ...(adjusted ? ["(SELECT COUNT(*) FROM transactions a WHERE a.adjusts_txn_id = transactions.id) = ?"] : []),
      ...takenBack.map(() => openPeriodSql("?")),
    ].join(" AND "),
    binds: [...SOURCE_HOLDS.map((k) => existing[k]), t.status === "posted" ? 0 : 1, date, ...(adjusted ? [adjusted.rows] : []), ...takenBack.map((x) => x.day)],
    ...(takenBack.length ? { before: takenBack.flatMap((x) => x.statements), chained: true } : {}),
    set: `status = ?, amount_cents = ?, txn_date = ?, source_date = ?, source_ts = ?, payee_raw = ?, payee_norm = ?, description = ?, raw_json = ?, review_status = ?,
      ${movedTo ? `category_code = ?, classified_by = '${classifiedBy.user}', ` : ""}updated_at = ?, updated_by = 'system'`,
    setBinds: [t.status, t.amount_cents, date, t.date, t.source_ts, t.payee_raw, normPayee(t.payee_raw), t.description, t.raw_json, review, ...(movedTo ? [movedTo] : []), now],
    audit: changedMoney
      ? {
          actor: "system",
          action: "source_update",
          before: recorded(existing),
          after: { ...recorded({ ...t, txn_date: date, review_status: review, category_code: movedTo ?? existing.category_code }), ...(takenBack.length ? { entries: takenBack.flatMap((x) => x.ids) } : {}) },
        }
      : [],
  });
  if ((await commitChange(db, g)) !== "changed") return null;
  if (late) await lateArrival(db, id, t, at.today);
  if (wasPosted && changedMoney) await eventSettled(db, "locked_change", id);
  const amounts = { amount: fmtMoney(existing.amount_cents), newAmount: fmtMoney(t.amount_cents) };
  if (amountChangedAfterConfirm) {
    await eventHappened(db, "amount_changed", id, movedTo
      ? msg("已確認的交易金額被來源改動：{amount} → {newAmount}，已改回待確認。之前的調整已沖回，這筆直接記在 {code}。", { ...amounts, code: movedTo })
      : msg("已確認的交易金額被來源改動：{amount} → {newAmount}，已改回待確認。", amounts));
  }
  if (passedBefore) {
    await eventHappened(db, "amount_changed", id, msg("自動分類的交易金額被來源改動：{amount} → {newAmount}，已改到待確認。", amounts));
  }
  return { id, outcome: "updated", becamePosted };
}

/**
 * SQL select-list: the columns `TxnState` adds to the transactions row `t`: `locked` (its month is closed) and
 * `effective_category_code`. Every reader of a 交易 the action rules judge selects them with this.
 */
export const txnStateSql = (t: string) => `${lockedFlagSql(`${t}.txn_date`)} AS locked, ${effectiveCategorySql(t)} AS effective_category_code`;

/** A 交易 as the action rules judge it. */
type StatedTxn = Txn & { locked: number; effective_category_code: string };

async function requireTxn(db: D1Database, id: string): Promise<StatedTxn> {
  const txn = await db.prepare(`SELECT t.*, ${txnStateSql("t")} FROM transactions t WHERE t.id = ?`).bind(id).first<StatedTxn>();
  if (!txn) throw new LedgerError("找不到這筆交易", 404);
  return txn;
}

const isActiveCategory = async (db: D1Database, code: string) => !!(await db.prepare("SELECT 1 FROM categories WHERE code = ? AND active = 1").bind(code).first());
const inactiveCategory = (code: string) => new LedgerError(msg("分類 {code} 不存在或已停用", { code }));

async function requireActiveCategory(db: D1Database, code: string) {
  if (!(await isActiveCategory(db, code))) throw inactiveCategory(code);
}

const CANNOT_EDIT = msg("不能修改；要更正分類請用「調整分類」");

/**
 * What can be done to a 交易: edit is a change of its 分類; void is for a manual 交易 only; adjust corrects its 分類
 * with a 調整 once its month is closed; reclassify asks the AI again.
 */
export type TxnAction = "edit" | "void" | "adjust" | "reclassify";
/** What the action rules read of a 交易: its own columns, and those `txnStateSql` adds. */
export type TxnState = Pick<Txn, "status" | "source" | "review_status" | "txn_date" | "amount_cents" | "category_code" | "adjusts_txn_id" | "raw_json"> & {
  /** Its month is closed */
  locked: number | boolean;
  /** Its effective 分類: its own, or the one its latest 調整 booked */
  effective_category_code: string;
};

/**
 * Why each action cannot be done now; null when it can. The pages decide which buttons to show with it and the writes
 * check the same, so the two never disagree. `confirm` is not a button of its own: it says whether the 交易 can end
 * confirmed with the 分類 it has (only 已入帳, never 待分類, not in a closed month, ADR 0003); the owner's write
 * (`ownerChangeStatements`) checks it whenever a change confirms the 交易, and the AI 指令's 確認交易 提案 reads it. A 交易
 * already confirmed is not refused by it: confirming it again changes nothing. Under which 會計科目 a 交易 can be filed
 * is `correctionTo`'s to say.
 * A Stripe payment that carries sales tax is never sent to the AI (ADR 0011 §11), so `reclassify` is refused for it.
 * A 調整 is changed only by adjusting its original 交易 again, so neither of its two 交易 can be edited, voided or
 * adjusted: each would leave the pair not summing to 0 or reversing a 分類 the original no longer has. For the same
 * reason a 交易 its 調整 moved to another 分類 is corrected only by another 調整, also once its month is reopened.
 */
export function txnBlockers(t: TxnState): Record<TxnAction | "confirm", LedgerError | null> {
  const posted = t.status === "posted";
  const locked = !!t.locked;
  const period = periodOf(t.txn_date);
  const ofPair = (what: Label) => (t.adjusts_txn_id ? new LedgerError(msg("調整分錄{what}。要更正分類請調整原交易", { what: msg(what) })) : null);
  const movedTo = t.effective_category_code !== t.category_code ? t.effective_category_code : null;
  const adjusted = (what: Label) => (movedTo ? new LedgerError(msg("這筆交易已經用調整改成 {code}，{what}", { code: movedTo, what: msg(what) })) : null);
  return {
    edit: !posted ? new LedgerError("只有已入帳的交易可以改分類") : ofPair("不能修改") ?? (locked ? lockedError(period, CANNOT_EDIT) : adjusted("不能直接改分類。要更正請再記一筆調整")),
    void:
      t.source !== "manual"
        ? new LedgerError("只有手動新增的交易可以作廢")
        : !posted
          ? new LedgerError("這筆交易已經作廢")
          : ofPair("不能作廢") ?? (locked ? lockedError(period, CANNOT_EDIT) : adjusted("不能作廢")),
    adjust: !posted
      ? new LedgerError("只有已入帳的交易可以調整")
      : ofPair("不能再調整") ??
        (!locked && !movedTo
          ? new LedgerError("這筆交易的月份還沒關帳，直接改分類就可以")
          : !t.amount_cents
            ? new LedgerError("金額是 0 的交易不影響損益，不用調整")
            : null),
    reclassify: !posted
      ? new LedgerError("只有已入帳的交易能重新分類")
      : t.review_status === "confirmed"
        ? new LedgerError("這筆已經確認過了，要改分類請直接改或用調整")
        : locked
          ? lockedError(period, "不能重新分類##這筆交易")
          : t.adjusts_txn_id
            ? new LedgerError("調整分錄不能重新分類")
            : (adjusted("不能重新分類") ?? (carriesSalesTax(t) ? new LedgerError("這筆 Stripe 收款含銷售稅，不送 AI 分類，請自己選分類（見 ADR 0011）") : null)),
    confirm: !posted
      ? new LedgerError("只有已入帳的交易可以確認")
      : t.category_code === UNCATEGORIZED
        ? new LedgerError("還沒選分類，不能確認")
        : locked
          ? lockedError(period, "不能確認")
          : null,
  };
}

/** 這筆交易現在可以做哪些操作。 */
export function txnActions(t: TxnState): Record<TxnAction, boolean> {
  const b = txnBlockers(t);
  return { edit: !b.edit, void: !b.void, adjust: !b.adjust, reclassify: !b.reclassify };
}

/** 不能做就丟出原因。 */
export function assertTxnAction(t: TxnState, action: TxnAction): void {
  const why = txnBlockers(t)[action];
  if (why) throw why;
}

/**
 * What a change by the program needs of a 交易 when it lands, as SQL conditions on the 交易 `t` (an alias, or
 * "transactions"): the SQL twins of what `txnBlockers` reads. Each change states the ones it needs (`systemChange`);
 * `posted`, `open` and `notAdjusted` are `txnBlockers`' 已入帳, month not closed, and neither one of a 調整's two
 * 交易 nor moved by one (through the effective 分類, as `txnBlockers` reads it).
 */
const NEEDS = {
  posted: (t: string) => `${t}.status = 'posted'`,
  pending: (t: string) => `${t}.status = 'pending'`,
  open: (t: string) => openPeriodSql(`${t}.txn_date`),
  unconfirmed: (t: string) => `${t}.review_status != 'confirmed'`,
  notOwnerFiled: (t: string) => `${t}.classified_by IS NOT '${classifiedBy.user}'`,
  uncategorized: (t: string) => `${t}.category_code = '${UNCATEGORIZED}'`,
  notAdjusted: (t: string) => `${ownTxnSql(t)} AND ${effectiveCategorySql(t)} = ${t}.category_code`,
} as const;
type Need = keyof typeof NEEDS;
const needsSql = (needs: readonly Need[], t: string) => needs.map((n) => NEEDS[n](t)).join(" AND ");

/** Open to automatic 分類: 已入帳, not confirmed, in a month that is not closed, and not filed by the owner. */
const AUTO_CLASSIFIABLE = ["posted", "unconfirmed", "open", "notOwnerFiled"] as const satisfies Need[];

/** What the owner writes on a 交易, by the field's name in a form: every write here checks it, whoever asks for it. */
export const TXN_FIELDS = {
  account_id: pickField("帳戶##一個"),
  txn_date: dayField("日期", { past: true }),
  /** In dollars, over zero: the direction is asked beside it */
  amount: moneyField("金額"),
  direction: choiceField("方向", ["out", "in"]),
  payee: textField("對象", 200, { required: true }),
  description: textField("說明##交易", 500),
  category_code: pickField("分類"),
  note: textField("備註", 500),
  /** Why a 調整 is made; both its 交易 keep it as their 備註 */
  reason: textField("調整原因", 500, { required: true }),
};

/**
 * Why the owner cannot change this 交易's 備註 now; null when they can. The 備註 is commentary, not an accounting
 * field, so neither a closed month (ADR 0003) nor a 調整 that moved the 交易 stops it. A 交易 that is not 已入帳 (作廢 or
 * pending) is not in the books, and a 調整分錄's 備註 is the reason its 調整 was recorded with. The 交易明細 page, its
 * write and the AI 指令's 備註 提案 all ask this.
 */
export function noteBlocker(t: Pick<TxnState, "status" | "adjusts_txn_id">): LedgerError | null {
  if (t.status !== "posted") return new LedgerError("只有已入帳的交易可以改備註");
  if (t.adjusts_txn_id) return new LedgerError("調整分錄不能改備註");
  return null;
}

export type { CommitWith } from "../lib/audit";

/** What the owner changes on a 交易. */
interface OwnerChange {
  category_code?: string;
  note?: string | null;
  /** The 交易 ends confirmed: refused on 待分類, and in a closed month (ADR 0003). */
  confirm?: boolean;
  /** Why, kept in the audit entry. */
  reason?: string;
}

/** What every page shows of a 交易 the owner decides on, for its form to send along (`shown` of a `Send`), under its effective 分類. */
export const txnShown = (t: Pick<StatedTxn, "txn_date" | "amount_cents" | "payee_raw" | "effective_category_code">) =>
  ({ txn_date: t.txn_date, amount_cents: t.amount_cents, payee: t.payee_raw, category_code: t.effective_category_code });

/**
 * What the owner's writes hold as read (`asReadChange`): the state the action rules judge (`txnBlockers`: its status,
 * month, amount, 分類 and effective 分類), the payee, its review status and 備註, and who filed it with what confidence
 * (what makes a card 有把握). The month and the effective 分類 are not columns: `stateAsRead` holds them.
 */
const OWNER_HOLDS = ["status", "txn_date", "amount_cents", "payee_raw", "category_code", "review_status", "note", "classified_by", "ai_confidence"] as const satisfies (keyof Txn)[];
const stateAsRead = (t: StatedTxn) => ({
  guard: `${lockedFlagSql()} = ? AND (${effectiveCategorySql("transactions")}) = ?`,
  binds: [t.locked ? 1 : 0, t.effective_category_code],
});

/**
 * The owner's change to one 交易, held as it was read (`asReadChange`): one UPDATE and one audit entry, after all of
 * its checks, so nothing is written when any of them fails, and written only if the 交易 is still as it was read when
 * the batch runs; nothing to change when nothing changes. Filing under another 會計科目 confirms it unless that is
 * 待分類 (`ownerReviewStatus`). A closed month allows only the note (`noteBlocker`): its 分類 and review status do
 * not change.
 */
async function ownerChangeStatements(db: D1Database, t: StatedTxn, ch: OwnerChange): Promise<GuardedStatements> {
  const code = ch.category_code ?? t.category_code;
  if (code !== t.category_code) {
    assertTxnAction(t, "edit");
    await requireActiveCategory(db, code);
  }
  const review = ch.confirm ? "confirmed" : code !== t.category_code ? ownerReviewStatus(code) : t.review_status;
  // Ends confirmed with the 分類 it will have, checked as `txnBlockers`' confirm whenever this changes the 分類 or the
  // status (a 交易 confirmed already and left as it is changes nothing, also in a closed month)
  if (review === "confirmed" && (review !== t.review_status || code !== t.category_code)) {
    const why = txnBlockers({ ...t, category_code: code }).confirm;
    if (why) throw why;
  }
  if (review !== t.review_status && t.locked) throw lockedError(periodOf(t.txn_date), "不能確認");
  const note = ch.note === undefined ? t.note : ch.note || null;
  if (note !== t.note) {
    const why = noteBlocker(t) ?? TXN_FIELDS.note.problem(note);
    if (why) throw why;
  }
  return asReadChange(db, {
    entity: "transaction",
    id: t.id,
    read: t,
    shows: txnShown(t),
    holds: OWNER_HOLDS,
    ...stateAsRead(t),
    next: { category_code: code, review_status: review, note },
    also: `${code !== t.category_code ? `classified_by = '${classifiedBy.user}', ` : ""}updated_at = ?, updated_by = 'user'`,
    alsoBinds: [nowIso()],
    audit: { actor: "user", action: ch.confirm && review === "confirmed" && t.review_status !== "confirmed" ? "confirm" : "update", ...(ch.reason?.trim() ? { after: { reason: stored(ch.reason.trim()) } } : {}) },
  });
}

/**
 * The owner's change, committed with `commitWith` (`commitChange`): refused (409) when the 交易 changed since it was
 * read, and, with statements of the caller's, when it changes nothing. Otherwise a change that changes nothing writes
 * nothing.
 */
async function ownerChange(db: D1Database, id: string, ch: OwnerChange, opts: CommitWith = {}): Promise<Txn> {
  const txn = await requireTxn(db, id);
  if ((await commitChange(db, await ownerChangeStatements(db, txn, ch), { ...opts, refuseMeanwhile: true })) === "nothing_to_change") return txn;
  return (await getTxn(db, id))!;
}

/** The owner changes a 交易's 分類 or note. Filing it under any 會計科目 but 待分類 confirms it. `decidedOn` as in `confirmTxn`. */
export async function updateTxnByUser(db: D1Database, id: string, patch: { category_code?: string; note?: string | null }, opts: CommitWith = {}): Promise<Txn> {
  return ownerChange(db, id, patch, opts);
}

/**
 * The owner changes only a 交易's 備註 ("" clears it): one UPDATE of the note and one audit entry, never its 分類 or
 * review status, so a 交易 in a closed month takes it too. Refused where `noteBlocker` says so. `decidedOn` as in
 * `confirmTxn`.
 */
export async function updateTxnNote(db: D1Database, id: string, note: string, opts: CommitWith = {}): Promise<Txn> {
  return ownerChange(db, id, { note }, opts);
}

/**
 * The owner confirms the current 分類. Refused while it is 待分類, and in a closed month (ADR 0003). `decidedOn`: what
 * the owner saw when deciding (`txnShown`); a 交易 no longer so is refused (409), unless it is confirmed already.
 */
export async function confirmTxn(db: D1Database, id: string, opts: CommitWith = {}): Promise<Txn> {
  return ownerChange(db, id, { confirm: true }, opts);
}

/**
 * How the owner's correction of a 交易's 分類 is made: an edit while its month is open, a 調整 once it is closed or
 * once a 調整 has moved it to another 分類.
 */
export type Correction = "edit" | "adjust";

/**
 * How a correction of this 交易's 分類 would be made now, or why it cannot be (it is not 已入帳, it is one of a 調整's
 * two 交易, or it is $0 in a closed month), whatever the 會計科目: `correctionTo` judges that too.
 */
export function correctionFor(t: TxnState): Correction | LedgerError {
  const b = txnBlockers(t);
  if (!b.edit) return "edit";
  if (!b.adjust) return "adjust";
  // In a closed month the edit's refusal only says to use a 調整, so the 調整's own refusal says why
  return (t.locked ? b.adjust : b.edit)!;
}

/** The 會計科目 a correction names: not `active` when it was turned off or there is none by that code. */
export interface CorrectionTarget {
  code: string;
  active: boolean;
}
const targetOf = async (db: D1Database, code: string): Promise<CorrectionTarget> => ({ code, active: await isActiveCategory(db, code) });

/**
 * What correcting this 交易 to a 會計科目 would be now: an edit, a 調整, "unchanged" (it counts there already), or why
 * it cannot be. Either way the 交易 ends confirmed, so never on 待分類: a 調整 to it would wait where no page lists it,
 * and the month it is dated in could not be closed. The one answer: `correctCategory` writes by it, and the AI 指令's
 * 改分類 提案 is made, shown and confirmed by it.
 */
export function correctionTo(t: TxnState, to: CorrectionTarget): Correction | "unchanged" | LedgerError {
  const how = correctionFor(t);
  if (how instanceof LedgerError) return how;
  if (to.code === t.effective_category_code) return "unchanged";
  if (to.code === UNCATEGORIZED) return how === "adjust" ? new LedgerError("調整要選一個分類，不能調整成待分類") : txnBlockers({ ...t, category_code: to.code }).confirm!;
  return to.active ? how : inactiveCategory(to.code);
}

/**
 * The owner corrects a 交易's 分類. How is decided by the state of the 交易 when the correction arrives, not when a
 * page or a 提案 was shown:
 * - month open: an edit that also confirms it, with `note` if given. Without `category_code` it confirms the current one.
 * - month closed, or the 交易 already moved by a 調整: a 調整 dated `today`, which needs a `reason`. It starts from
 *   the effective 分類, so a second 調整 reverses the first one's 分類, and one to the 分類 the 交易 already has is
 *   refused.
 * A caller with no reason to give (no `reason` at all, like the 儲存並確認 form) always edits, and an edit is refused
 * where a 調整 is needed. One commit, with `commitWith` in it. An edit holds the 交易 as it was read, and
 * `decidedOn` names what the caller decided on before that (what a page showed; 確認全部有把握的: the card it judged
 * 有把握): a 交易 that changed meanwhile is refused (409) with nothing written, unless it is as corrected already.
 */
export async function correctCategory(
  db: D1Database,
  id: string,
  change: { category_code?: string; note?: string | null; reason?: string },
  { today, ...opts }: { today?: string } & CommitWith = {},
): Promise<{ via: Correction; txn: Txn }> {
  const t = await requireTxn(db, id);
  const to = await targetOf(db, change.category_code ?? t.effective_category_code);
  const how = correctionTo(t, to);
  if (how instanceof LedgerError) throw how;
  const { reason } = change;
  // An edit takes a reason but does not need one
  const tooLong = reason?.trim() ? TXN_FIELDS.reason.problem(reason) : null;
  if (tooLong) throw tooLong;
  if (reason === undefined || correctionFor(t) === "edit") {
    await commitChange(db, await ownerChangeStatements(db, t, { ...change, confirm: true }), { ...opts, refuseMeanwhile: true });
    return { via: "edit", txn: (await getTxn(db, id))! };
  }
  if (how === "unchanged") throw new LedgerError(msg("新分類和目前的分類 {code} 相同", { code: to.code }));
  const stmts = await adjustStatements(db, t, to.code, reason, today ?? bizDate());
  try {
    await commitChange(db, newRows("transaction", stmts, { ...t, ...txnShown(t) }), opts);
  } catch (e) {
    // Another 調整 of this 交易 was recorded after it was read here (a form sent twice, say): this one would reverse a
    // 分類 the 交易 no longer has, so trg_txn_adjust_chain aborted the whole batch
    if (e instanceof Error && e.message.includes("adjusted meanwhile")) throw new LedgerError("這筆交易剛剛已經調整過了，請重新整理再看一次", 409);
    throw e;
  }
  return { via: "adjust", txn: (await getTxn(db, id))! };
}

/**
 * The most one 手動交易 can be, in either direction: $1,000,000,000.00. A real one is far below it, so more is a typing
 * slip; and sums of amounts up to it stay within what integer cents hold exactly (rule 5).
 */
export const MAX_MANUAL_CENTS = 100_000_000_000;

/** The 新增交易 form: a positive amount, with its direction beside it. Throws LedgerError on a value a field cannot take. */
export function manualTxnFromForm(b: Form): ManualTxnInput {
  const { reason: _, ...fields } = TXN_FIELDS;
  const { amount, direction, ...v } = readForm(b, fields);
  return { ...v, amount_cents: direction === "in" ? amount : -amount, description: v.description || null, note: v.note || null };
}

export interface ManualTxnInput {
  account_id: string;
  txn_date: string;
  amount_cents: number;
  payee: string;
  description?: string | null;
  category_code: string;
  note?: string | null;
}

/**
 * Why a 手動交易 cannot be recorded now: every reason, in the order createManualTxn gives them; empty when it can be.
 * A closed month is the only 409 among them, the one the owner can lift (by unlocking the month) before recording.
 * A 手動交易 is a 股東代墊, what the owner bought with their own money, so its 會計科目 is an expense or an asset (the
 * owner's decision): never 股東往來, income or 待分類. The 新增交易 form and the AI 指令's 股東代墊 提案 (when
 * proposed, shown and confirmed) ask this same question instead of restating the checks.
 */
export async function manualTxnProblems(db: D1Database, input: ManualTxnInput, today = bizDate()): Promise<LedgerError[]> {
  const period = periodOf(input.txn_date);
  const [acct, locked, cat] = await Promise.all([
    getAccount(db, input.account_id),
    isLockedDb(db, period),
    db.prepare("SELECT name, kind, active FROM categories WHERE code = ?").bind(input.category_code).first<Pick<Category, "name" | "kind" | "active">>(),
  ]);
  const problems = [
    !acct?.active ? new LedgerError("帳戶不存在") : !acceptsManualTxns(acct) ? new LedgerError("銀行帳戶的交易由同步寫入，不能手動新增") : null,
    !input.amount_cents
      ? new LedgerError("金額不能是 0")
      : Math.abs(input.amount_cents) > MAX_MANUAL_CENTS
        ? new LedgerError(msg("金額太大，一筆最多 {max}", { max: fmtMoney(MAX_MANUAL_CENTS) }))
        : null,
    TXN_FIELDS.payee.problem(input.payee),
    TXN_FIELDS.description.problem(input.description),
    TXN_FIELDS.note.problem(input.note),
    // A day that does not exist is in no month, so in no report
    !isDay(input.txn_date) ? new LedgerError(msg("沒有 {date} 這一天", { date: input.txn_date })) : TXN_FIELDS.txn_date.problem(input.txn_date, today),
    locked ? lockedError(period, "不能新增交易到這個月") : null,
    !cat?.active
      ? inactiveCategory(input.category_code)
      : cat.kind !== "expense" && cat.kind !== "asset"
        ? new LedgerError(msg("{category} 不是費用或資產分類；股東代墊要記成實際買了什麼", { category: `${input.category_code} ${said(cat.name)}` }))
        : null,
  ];
  return problems.filter((p) => p !== null);
}

/**
 * The INSERT of a 交易 no source reports: a 手動交易, or either of a 調整's two. Always manual, 已入帳 and filed by the
 * owner, dated `txn_date` both in the books and at its source. `by`: who writes it (the system only takes a 調整 back);
 * `when`: written only if this SQL condition holds as the batch runs (constants).
 */
function ownerTxnInsert(
  db: D1Database,
  r: Pick<Txn, "id" | "account_id" | "txn_date" | "amount_cents" | "payee_raw" | "payee_norm" | "description" | "category_code" | "review_status" | "adjusts_txn_id" | "note">,
  { by = "user", when = "1" }: { by?: "user" | "system"; when?: string } = {},
): D1PreparedStatement {
  const now = nowIso();
  return db
    .prepare(
      `INSERT INTO transactions (id, account_id, source, txn_date, source_date, amount_cents, payee_raw, payee_norm, description,
         category_code, status, review_status, classified_by, adjusts_txn_id, note, created_at, updated_at, updated_by)
       SELECT ?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?, 'posted', ?, '${classifiedBy.user}', ?, ?, ?, ?, ? WHERE ${when}`,
    )
    .bind(r.id, r.account_id, r.txn_date, r.txn_date, r.amount_cents, r.payee_raw, r.payee_norm, r.description, r.category_code, r.review_status, r.adjusts_txn_id, r.note, now, now, by);
}

/**
 * The two 交易 of a 調整 of `t`, dated `day`, of opposite amounts, on its account, so they sum to 0 and its balance
 * does not change: one takes the amount out of the 會計科目 `from`, one books it in `to`. Both keep the reason as their
 * 備註. The reversal is written first: trg_txn_adjust_chain (migration 0019) checks each against the 交易 as it stands then.
 * Their words are part of the books, so they stay in the language they were written in.
 */
function adjustmentPair(db: D1Database, t: Txn, from: string, to: string, at: { day: string; reason: string; by?: "user" | "system"; when?: string }): { ids: string[]; statements: D1PreparedStatement[] } {
  const mk = (amount: number, code: string, what: Message) => {
    const id = ulid();
    const stmt = ownerTxnInsert(db, {
      id, account_id: t.account_id, txn_date: at.day, amount_cents: amount, payee_raw: t.payee_raw, payee_norm: t.payee_norm,
      description: say("調整 {date} 的交易：{what}", { date: t.txn_date, what }), category_code: code, review_status: "confirmed", adjusts_txn_id: t.id, note: at.reason,
    }, at);
    return { id, stmt };
  };
  const pair = [mk(-t.amount_cents, from, msg("沖回 {code}", { code: from })), mk(t.amount_cents, to, msg("改記 {code}", { code: to }))];
  return { ids: pair.map((x) => x.id), statements: pair.map((x) => x.stmt) };
}

/**
 * Records a 手動交易, refused with all of `manualTxnProblems`. Only on a manual account (股東代墊): a bank
 * account's 交易 come from the bank, and one added by hand would break the balance check.
 * `id`: the 交易's id, for a caller that needs it before the write (a 收據 stored first is filed under it).
 */
export async function createManualTxn(db: D1Database, input: ManualTxnInput, today = bizDate(), opts: { id?: string } & CommitWith = {}): Promise<Txn> {
  const problem = allOf(await manualTxnProblems(db, input, today));
  if (problem) throw problem;
  const id = opts.id ?? ulid();
  await commitChange(
    db,
    newRows("transaction", [
      ownerTxnInsert(db, {
        id, account_id: input.account_id, txn_date: input.txn_date, amount_cents: input.amount_cents, payee_raw: input.payee, payee_norm: normPayee(input.payee),
        description: input.description ?? null, category_code: input.category_code, review_status: ownerReviewStatus(input.category_code), adjusts_txn_id: null,
        note: input.note ?? null,
      }),
      auditEntry(db, { actor: "user", action: "create", entity: "transaction", id: id, after: { ...input } }),
    ]),
    opts,
  );
  return (await getTxn(db, id))!;
}

/**
 * Voids a 手動交易; a bank's 交易 cannot be voided. Written only if the 交易 is still as it was read, and as the owner
 * saw it (`decidedOn`): one voided or changed meanwhile is refused (409) with nothing written.
 */
export async function voidManualTxn(db: D1Database, id: string, opts: CommitWith = {}): Promise<void> {
  const txn = await requireTxn(db, id);
  if (txn.source === "manual" && txn.status === "void") return;
  assertTxnAction(txn, "void");
  const g = asReadChange(db, {
    entity: "transaction",
    id,
    read: txn,
    shows: txnShown(txn),
    holds: OWNER_HOLDS,
    ...stateAsRead(txn),
    next: { status: "void" },
    also: "updated_at = ?, updated_by = 'user'",
    alsoBinds: [nowIso()],
    audit: { actor: "user", action: "void" },
  });
  await commitChange(db, g, { ...opts, refuseMeanwhile: true });
}

/**
 * A 調整: the correction of a 交易's 分類 once its month is closed, or once an earlier 調整 moved it. Its pair
 * (`adjustmentPair`) reverses the effective 分類, which is what makes corrections chain: a second 調整 reverses the
 * first one's 分類, never the 交易's own a second time. Its two statements, then the audit entry, after the checks
 * `correctionTo` (which allowed it) does not make: the reason, and today's month.
 */
async function adjustStatements(db: D1Database, t: StatedTxn, newCategory: string, reason: string, today: string): Promise<D1PreparedStatement[]> {
  const from = t.effective_category_code;
  const why = TXN_FIELDS.reason.read(reason);
  await assertOpen(db, today, "無法記調整");
  const { ids, statements } = adjustmentPair(db, t, from, newCategory, { day: today, reason: why });
  return [...statements, auditEntry(db, { actor: "user", action: "adjust", entity: "transaction", id: t.id, before: { category_code: from }, after: { category_code: newCategory, reason: stored(why), entries: ids } })];
}

export interface Classification {
  code: string;
  review: Txn["review_status"];
  /** Who decided: a 固定對應, a 規則 or the AI */
  by: ClassifiedBy;
  confidence?: number | null;
  reason?: string | null;
}

/**
 * SQL condition: automatic 分類 may still write to the 交易 (`AUTO_CLASSIFIABLE`). `t` is the transactions alias. The
 * engine selects with it to avoid a wasted AI call; `applyClassification` holds it at the moment of writing.
 */
export const autoClassifiableSql = (t = "transactions") => needsSql(AUTO_CLASSIFIABLE, t);

/** The 分類 a caller decided on: the row as it read it. */
export type ClassifiedFrom = Pick<Txn, "id" | "category_code" | "classified_by" | "review_status">;

/** A change the program makes to one 交易: what it needs of the 交易, and what it sets. */
interface SystemChange {
  id: string;
  /** What the 交易 must be when the change lands (`NEEDS`) */
  needs: readonly Need[];
  /** The 交易 as the caller read it, also held: its 分類, who filed it and its review status */
  from?: ClassifiedFrom;
  /** What it sets (constants; its `?` bound by `setBinds`); `updated_at` and `updated_by` are set with it */
  set: string;
  setBinds: unknown[];
  by: "system" | "ai";
  audit: GuardedChange<"transaction">["audit"];
}

/**
 * The one path of a change by the program, beside the owner's (`ownerChangeStatements`): written only if, when the
 * batch runs, the 交易 is still what the change needs and still as the caller read it.
 */
function systemChange(db: D1Database, c: SystemChange): GuardedStatements {
  const read = c.from ? ["category_code = ?", "classified_by IS ?", "review_status = ?"] : [];
  return guardedChange(db, {
    entity: "transaction",
    id: c.id,
    guard: [needsSql(c.needs, "transactions"), ...read].join(" AND "),
    binds: c.from ? [c.from.category_code, c.from.classified_by, c.from.review_status] : [],
    set: `${c.set}, updated_at = ?, updated_by = ?`,
    setBinds: [...c.setBinds, nowIso(), c.by],
    audit: c.audit,
  });
}

/**
 * Writes an automatic 分類 (固定對應, 規則, AI) and its audit entry in one batch, only if at that moment
 * - the 交易 is still open to automatic 分類 (`autoClassifiableSql`), and
 * - its 分類 is still the one the caller decided on (`from`: a 規則 or the owner may have filed it meanwhile).
 * Otherwise nothing is written and it returns false: an AI answer that arrives after the owner decided, or after the
 * month closed, is dropped. The audit entry's `before` is read from the row it writes over.
 *
 * `request`: the owner asked for this 分類 (請 AI 重新分類). Their request may replace a 分類 they filed themselves
 * that is back in 待確認, so the "not filed by the owner" condition does not apply; the request is recorded in the
 * same batch. The owner files a 分類 with `updateTxnByUser`. The request's `commitWith` commits with the 分類
 * (`commitChange`, src/lib/audit.ts): with it, an answer dropped is refused (`answerDropped`).
 */
export async function applyClassification(db: D1Database, from: ClassifiedFrom, c: Classification, request?: { hint?: string } & CommitWith): Promise<boolean> {
  const ai = isAi(c.by);
  const before = { fromRow: ["category_code", "review_status"] } as const;
  const g = systemChange(db, {
    id: from.id,
    needs: request ? ["posted", "unconfirmed", "open"] : AUTO_CLASSIFIABLE,
    from,
    set: "category_code = ?, review_status = ?, classified_by = ?, ai_confidence = ?, ai_reason = ?",
    setBinds: [c.code, c.review, c.by, c.confidence ?? null, c.reason ?? null],
    by: ai ? "ai" : "system",
    audit: [
      { actor: ai ? "ai" : "system", action: "classify", before, after: { category_code: c.code, review_status: c.review, by: c.by, ...(c.confidence != null ? { confidence: c.confidence } : {}) } },
      ...(request ? [{ actor: "user", action: "reclassify", before, after: { hint: request.hint, category_code: c.code } } as const] : []),
    ],
  });
  return (await commitChange(db, g, { commitWith: request?.commitWith, meanwhile: answerDropped() })) === "changed";
}

/** The owner's 請 AI 重新分類 whose answer `applyClassification` dropped (409). */
export const answerDropped = () => new LedgerError("AI 回答之前，這筆交易已經被確認、改了分類或關帳，AI 的結果沒有套用", 409);

/**
 * The system sends a 交易 a 規則 or the owner filed back to 待確認, with another 分類 suggested: a Mercury deposit from
 * Stripe filed as income that is the Mercury side of a Stripe payout (ADR 0011 §13). Unlike applyClassification,
 * a confirmed or owner-filed 交易 is included: it waits in 待確認 until the owner confirms the suggestion or files it
 * otherwise. Written only if at that moment the 交易 is 已入帳, in an open month, neither a 調整's row nor moved by
 * one (`NEEDS`), and as the caller read it (`from`); one audit entry with the reason. `commitWith` commits with it (`commitChange`:
 * with it, a 交易 changed meanwhile is refused). Returns whether it wrote.
 */
export async function returnToReview(db: D1Database, from: ClassifiedFrom, c: { code: string; by: ClassifiedBy; reason: string }, opts: CommitWith = {}): Promise<boolean> {
  const g = systemChange(db, {
    id: from.id,
    needs: ["posted", "open", "notAdjusted"],
    from,
    set: "category_code = ?, review_status = 'needs_review', classified_by = ?, ai_confidence = NULL, ai_reason = ?",
    setBinds: [c.code, c.by, c.reason],
    by: "system",
    audit: {
      actor: "system",
      action: "classify",
      before: { fromRow: { category_code: "category_code", review_status: "review_status", by: "classified_by" } },
      after: { category_code: c.code, review_status: "needs_review", by: c.by, reason: c.reason },
    },
  });
  return (await commitChange(db, g, opts)) === "changed";
}

/**
 * Hands a 交易 on 待分類 back to the AI's queue: its classified_by goes back to NULL, as for a 交易 nobody has
 * classified, with an audit entry that says why. For one an earlier version kept there as filed: by a 固定對應 it does not
 * have (a Treasury type), or by a 規則 that filed nothing. Written only if at that moment the 交易 is still open to
 * automatic 分類, on 待分類, and as the caller read it (`from`); returns whether it wrote.
 */
export async function releaseToAiQueue(db: D1Database, from: ClassifiedFrom, reason: string): Promise<boolean> {
  const g = systemChange(db, {
    id: from.id,
    needs: [...AUTO_CLASSIFIABLE, "uncategorized"],
    from,
    set: "classified_by = NULL",
    setBinds: [],
    by: "system",
    audit: { actor: "system", action: "classify", before: { fromRow: { by: "classified_by" } }, after: { by: null, reason } },
  });
  return (await commitChange(db, g)) === "changed";
}

/** 來源查不到的 pending 交易（Mercury 回 404）：作廢，並留操作紀錄。已經不是 pending 就不動，回傳 false。 */
export async function voidMissingSourceTxn(db: D1Database, id: string): Promise<boolean> {
  const g = systemChange(db, {
    id,
    needs: ["pending"],
    set: "status = 'void'",
    setBinds: [],
    by: "system",
    audit: { actor: "system", action: "void", before: { status: "pending" }, after: { status: "void", reason: stored(msg("銀行查不到這筆交易")) } },
  });
  return (await commitChange(db, g)) === "changed";
}
