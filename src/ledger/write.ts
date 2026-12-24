// 所有對交易的寫入都經過這個檔案：去重、關帳檢查、修改紀錄。
import { asReadChange, auditEntry, commitChange, guardedChange, newRows, type CommitWith, type GuardedChange, type GuardedStatements } from "../lib/audit";
import { UNCATEGORIZED, ownerReviewStatus } from "../category-roles";
import type { Category } from "../categories";
import { eventHappened } from "../alerts";
import { LedgerError, changedMeanwhile } from "../lib/errors";
import { acceptsManualTxns, getAccount } from "./accounts";
import { assertOpen, isLocked as isLockedDb, lockedError, lockedFlagSql, openPeriodSql } from "./periods";
import { effectiveCategorySql, ownTxnSql } from "./readings";
import { bizDate, fmtMoney, isDay, normalizeDay, normPayee, nowIso, parseDollars, periodOf, ulid } from "../lib/util";
import { DAY, optional, str, type Form } from "../lib/form";
import { carriesSalesTax } from "../sync/stripe-facts";
import { z } from "zod";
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
  /** 已關帳月份；批次同步時先查好傳進來，省掉每筆一次查詢 */
  locked?: Set<string>;
  /** 已經查好的既有資料（null = 確定不存在）；不傳就自己查 */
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

/**
 * 寫入或更新一筆來自外部的交易。
 * - 用 (source, external_id) 去重。
 * - 已關帳月份裡的已入帳交易不改，改記警示。
 * - 新入帳的交易日期落在已關帳月份時，記到今天，原始日期保留在 source_date。
 * - 你確認過的分類和備註不會被覆寫。
 */
export async function upsertSourceTxn(db: D1Database, t: SourceTxn, opts: UpsertOpts = {}): Promise<UpsertResult> {
  if (normalizeDay(t.date) !== t.date) throw new LedgerError(`交易日期格式不對：${t.date}`);
  const now = nowIso();
  const today = opts.today ?? bizDate();
  const isLocked = async (period: string) => (opts.locked ? opts.locked.has(period) : isLockedDb(db, period));
  const existing = opts.existing !== undefined ? opts.existing : ((await sourceTxnsByExternalId(db, t.source, [t.external_id])).get(t.external_id) ?? null);
  const payeeNorm = normPayee(t.payee_raw);

  // 已入帳的交易要記在哪一天：原始日期所在月份已關帳，就改記今天。
  const bookDate = async (): Promise<{ date: string; late: boolean }> => {
    if (t.status === "posted" && (await isLocked(periodOf(t.date)))) return { date: today, late: true };
    return { date: t.date, late: false };
  };
  const lateAlert = (id: string) =>
    eventHappened(db, "late_arrival", id, `交易 ${t.payee_raw ?? ""} ${fmtMoney(t.amount_cents)} 的原始日期 ${t.date} 所在月份已關帳，改記在 ${today}。`);

  if (!existing) {
    const id = ulid();
    const { date, late } = await bookDate();
    await db
      .prepare(
        `INSERT INTO transactions (id, account_id, source, external_id, txn_date, source_date, source_ts, amount_cents,
           payee_raw, payee_norm, description, category_code, status, review_status, raw_json, created_at, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '${UNCATEGORIZED}', ?, ?, ?, ?, ?, 'system')`,
      )
      .bind(id, t.account_id, t.source, t.external_id, date, t.date, t.source_ts, t.amount_cents, t.payee_raw, payeeNorm, t.description,
        t.status, t.status === "posted" ? "needs_review" : "auto", t.raw_json, now, now)
      .run();
    if (late) await lateAlert(id);
    return { id, outcome: "inserted", becamePosted: t.status === "posted" };
  }

  const changedMoney = existing.amount_cents !== t.amount_cents || existing.status !== t.status;

  if (existing.status === "posted" && (await isLocked(periodOf(existing.txn_date)))) {
    if (!changedMoney) return { id: existing.id, outcome: "unchanged", becamePosted: false };
    await eventHappened(db, "locked_change", existing.id,
      `來源想修改已關帳的交易（${existing.txn_date} ${existing.payee_raw ?? ""}）：金額 ${fmtMoney(existing.amount_cents)} → ${fmtMoney(t.amount_cents)}，狀態 ${existing.status} → ${t.status}。沒有寫入；請解除關帳後重新同步。`);
    return { id: existing.id, outcome: "blocked", becamePosted: false };
  }

  const becamePosted = existing.status !== "posted" && t.status === "posted";
  let txnDate = existing.txn_date;
  let late = false;
  if (becamePosted || existing.status !== "posted") ({ date: txnDate, late } = await bookDate());

  const amountChangedAfterConfirm = existing.review_status === "confirmed" && existing.amount_cents !== t.amount_cents;
  let reviewStatus = existing.review_status;
  if (amountChangedAfterConfirm) reviewStatus = "needs_review";
  else if (becamePosted && !existing.classified_by) reviewStatus = "needs_review";

  const unchanged = !changedMoney && txnDate === existing.txn_date && existing.payee_raw === t.payee_raw &&
    existing.description === t.description && existing.source_date === t.date && reviewStatus === existing.review_status;
  if (unchanged) return { id: existing.id, outcome: "unchanged", becamePosted: false };

  const stmts = [
    db
      .prepare(
        `UPDATE transactions SET status = ?, amount_cents = ?, txn_date = ?, source_date = ?, source_ts = ?, payee_raw = ?, payee_norm = ?,
           description = ?, raw_json = ?, review_status = ?, updated_at = ?, updated_by = 'system' WHERE id = ?`,
      )
      .bind(t.status, t.amount_cents, txnDate, t.date, t.source_ts, t.payee_raw, payeeNorm, t.description, t.raw_json, reviewStatus, now, existing.id),
  ];
  if (changedMoney) {
    stmts.push(auditEntry(db, { actor: "system", action: "source_update", entity: "transaction", id: existing.id, before: { status: existing.status, amount_cents: existing.amount_cents, txn_date: existing.txn_date }, after: { status: t.status, amount_cents: t.amount_cents, txn_date: txnDate } }));
  }
  await db.batch(stmts);
  if (late) await lateAlert(existing.id);
  if (amountChangedAfterConfirm) {
    await eventHappened(db, "amount_changed", existing.id, `已確認的交易金額被來源改動：${fmtMoney(existing.amount_cents)} → ${fmtMoney(t.amount_cents)}，已改回待確認。`);
  }
  return { id: existing.id, outcome: "updated", becamePosted };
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
const inactiveCategory = (code: string) => new LedgerError(`分類 ${code} 不存在或已停用`);

async function requireActiveCategory(db: D1Database, code: string) {
  if (!(await isActiveCategory(db, code))) throw inactiveCategory(code);
}

const CANNOT_EDIT = "不能修改。要更正分類請用「調整」。";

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
  const ofPair = (what: string) => (t.adjusts_txn_id ? new LedgerError(`調整分錄${what}。要更正分類請調整原交易`) : null);
  const movedTo = t.effective_category_code !== t.category_code ? t.effective_category_code : null;
  const adjusted = (what: string) => (movedTo ? new LedgerError(`這筆交易已經用調整改成 ${movedTo}，${what}`) : null);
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
          ? lockedError(period, "不能重新分類")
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

/** The longest 備註 a 交易 takes: every write of a 備註 checks it (`noteProblem`), and the forms type it. */
export const NOTE_MAX = 500;

/** Why `note` cannot be a 交易's 備註, or null. */
const noteProblem = (note: string | null | undefined): LedgerError | null => ((note ?? "").length > NOTE_MAX ? new LedgerError(`備註最多 ${NOTE_MAX} 個字`) : null);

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

/** What the owner's writes are decided on: the columns they hold as read. A caller may name some it decided on earlier. */
export type DecidedOn = Partial<Pick<Txn, (typeof OWNER_HOLDS)[number]>>;

/**
 * What the owner's writes hold as read (`asReadChange`): the state the action rules judge (`txnBlockers`: its status,
 * month, amount, 分類 and effective 分類), its review status and 備註, and who filed it with what confidence (what
 * makes a card 有把握). The month and the effective 分類 are not columns: `stateAsRead` holds them.
 */
const OWNER_HOLDS = ["status", "txn_date", "amount_cents", "category_code", "review_status", "note", "classified_by", "ai_confidence"] as const satisfies (keyof Txn)[];
const stateAsRead = (t: StatedTxn) => ({
  guard: `${lockedFlagSql()} = ? AND (${effectiveCategorySql("transactions")}) = ?`,
  binds: [t.locked ? 1 : 0, t.effective_category_code],
});

/**
 * The 交易 as read, refused (409, nothing written) when it is no longer as the caller decided (`decidedOn`); a 分類
 * that changed is named, so the owner sees what they would have confirmed.
 */
async function requireTxnAsDecided(db: D1Database, id: string, decidedOn: DecidedOn = {}): Promise<StatedTxn> {
  const t = await requireTxn(db, id);
  for (const [k, v] of Object.entries(decidedOn)) {
    if (t[k as keyof DecidedOn] === v) continue;
    if (k !== "category_code") throw changedMeanwhile("這筆交易");
    const cat = await db.prepare("SELECT name FROM categories WHERE code = ?").bind(t.category_code).first<{ name: string }>();
    throw new LedgerError(`這筆交易的分類剛剛變成 ${t.category_code}${cat ? ` ${cat.name}` : ""}，請重新整理再確認`, 409);
  }
  return t;
}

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
    const why = noteBlocker(t) ?? noteProblem(note);
    if (why) throw why;
  }
  return asReadChange(db, {
    entity: "transaction",
    id: t.id,
    read: t,
    holds: OWNER_HOLDS,
    ...stateAsRead(t),
    next: { category_code: code, review_status: review, note },
    also: `${code !== t.category_code ? `classified_by = '${classifiedBy.user}', ` : ""}updated_at = ?, updated_by = 'user'`,
    alsoBinds: [nowIso()],
    audit: { actor: "user", action: ch.confirm && review === "confirmed" && t.review_status !== "confirmed" ? "confirm" : "update", ...(ch.reason?.trim() ? { after: { reason: ch.reason.trim() } } : {}) },
  });
}

/**
 * The owner's change, committed with `commitWith` (`commitChange`): refused (409) when the 交易 changed since it was
 * read, and, with statements of the caller's, when it changes nothing. Otherwise a change that changes nothing writes
 * nothing.
 */
async function ownerChange(db: D1Database, id: string, ch: OwnerChange, opts: { decidedOn?: DecidedOn } & CommitWith = {}): Promise<Txn> {
  const txn = await requireTxnAsDecided(db, id, opts.decidedOn);
  if ((await commitChange(db, await ownerChangeStatements(db, txn, ch), { commitWith: opts.commitWith, refuseMeanwhile: true })) === "nothing_to_change") return txn;
  return (await getTxn(db, id))!;
}

/** The owner changes a 交易's 分類 or note. Filing it under any 會計科目 but 待分類 confirms it. */
export async function updateTxnByUser(db: D1Database, id: string, patch: { category_code?: string; note?: string | null }, opts: CommitWith = {}): Promise<Txn> {
  return ownerChange(db, id, patch, opts);
}

/**
 * The owner changes only a 交易's 備註 ("" clears it): one UPDATE of the note and one audit entry, never its 分類 or
 * review status, so a 交易 in a closed month takes it too. Refused where `noteBlocker` says so.
 */
export async function updateTxnNote(db: D1Database, id: string, note: string, opts: CommitWith = {}): Promise<Txn> {
  return ownerChange(db, id, { note }, opts);
}

/**
 * The owner confirms the current 分類. Refused while it is 待分類, and in a closed month (ADR 0003). `decidedOn`: what
 * the owner saw when deciding (the AI 指令's 確認交易 card: its 分類); a 交易 no longer so is refused (409).
 */
export async function confirmTxn(db: D1Database, id: string, opts: { decidedOn?: DecidedOn } & CommitWith = {}): Promise<Txn> {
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
 * `decidedOn` names what the caller decided on before that (確認全部有把握的: the card it judged 有把握): a 交易 that
 * changed meanwhile is refused (409) with nothing written.
 */
export async function correctCategory(
  db: D1Database,
  id: string,
  change: { category_code?: string; note?: string | null; reason?: string },
  opts: { today?: string; decidedOn?: DecidedOn } & CommitWith = {},
): Promise<{ via: Correction; txn: Txn }> {
  const t = await requireTxnAsDecided(db, id, opts.decidedOn);
  const to = await targetOf(db, change.category_code ?? t.effective_category_code);
  const how = correctionTo(t, to);
  if (how instanceof LedgerError) throw how;
  const { reason } = change;
  if (reason === undefined || correctionFor(t) === "edit") {
    await commitChange(db, await ownerChangeStatements(db, t, { ...change, confirm: true }), { commitWith: opts.commitWith, refuseMeanwhile: true });
    return { via: "edit", txn: (await getTxn(db, id))! };
  }
  if (how === "unchanged") throw new LedgerError(`新分類和目前的分類 ${to.code} 相同`);
  const stmts = await adjustStatements(db, t, to.code, reason, opts.today ?? bizDate());
  try {
    await commitChange(db, newRows("transaction", stmts), { commitWith: opts.commitWith });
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

/** 新增交易表單：金額是正數，方向另選；日期不能是未來。格式不對丟 LedgerError 或 ZodError（400）。 */
export function manualTxnFromForm(b: Form): ManualTxnInput {
  const cents = parseDollars(str(b.amount));
  if (cents == null || cents <= 0) throw new LedgerError("金額格式不對，請輸入正數，例如 49.00");
  const v = z
    .object({ account_id: z.string().min(1), txn_date: DAY, payee: z.string().min(1).max(200), category_code: z.string().min(1) })
    .parse({ account_id: str(b.account_id), txn_date: str(b.txn_date), payee: str(b.payee), category_code: str(b.category_code) });
  return { ...v, amount_cents: str(b.direction) === "in" ? cents : -cents, description: optional(b.description), note: optional(b.note) };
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
 * Why a 手動交易 cannot be recorded now: every reason, in the order createManualTxn refuses with them; empty when it can
 * be. A closed month is the only 409 among them, the one the owner can lift (by unlocking the month) before recording.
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
        ? new LedgerError(`金額太大，一筆最多 ${fmtMoney(MAX_MANUAL_CENTS)}`)
        : null,
    noteProblem(input.note),
    // A day that does not exist is in no month, so in no report
    !isDay(input.txn_date) ? new LedgerError(`沒有 ${input.txn_date} 這一天`) : input.txn_date > today ? new LedgerError("日期不能是未來") : null,
    locked ? lockedError(period, "不能新增交易到這個月") : null,
    !cat?.active
      ? inactiveCategory(input.category_code)
      : cat.kind !== "expense" && cat.kind !== "asset"
        ? new LedgerError(`${input.category_code} ${cat.name} 不是費用或資產分類；股東代墊要記成實際買了什麼`)
        : null,
  ];
  return problems.filter((p) => p !== null);
}

/**
 * The INSERT of a 交易 the owner records by hand: a 手動交易, or either of a 調整's two 交易. Always manual, 已入帳 and
 * filed by the owner, dated `txn_date` both in the books and at its source.
 */
function ownerTxnInsert(
  db: D1Database,
  r: Pick<Txn, "id" | "account_id" | "txn_date" | "amount_cents" | "payee_raw" | "payee_norm" | "description" | "category_code" | "review_status" | "adjusts_txn_id" | "note">,
  now = nowIso(),
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO transactions (id, account_id, source, txn_date, source_date, amount_cents, payee_raw, payee_norm, description,
         category_code, status, review_status, classified_by, adjusts_txn_id, note, created_at, updated_at, updated_by)
       VALUES (?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?, 'posted', ?, '${classifiedBy.user}', ?, ?, ?, ?, 'user')`,
    )
    .bind(r.id, r.account_id, r.txn_date, r.txn_date, r.amount_cents, r.payee_raw, r.payee_norm, r.description, r.category_code, r.review_status, r.adjusts_txn_id, r.note, now, now);
}

/**
 * Records a 手動交易, refused with the first of `manualTxnProblems`. Only on a manual account (股東代墊): a bank
 * account's 交易 come from the bank, and one added by hand would break the balance check.
 * `id`: the 交易's id, for a caller that needs it before the write (a 收據 stored first is filed under it).
 */
export async function createManualTxn(db: D1Database, input: ManualTxnInput, today = bizDate(), opts: { id?: string } & CommitWith = {}): Promise<Txn> {
  const [problem] = await manualTxnProblems(db, input, today);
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
 * Voids a 手動交易; a bank's 交易 cannot be voided. Written only if the 交易 is still as it was read: one voided or
 * changed meanwhile is refused (409) with nothing written.
 */
export async function voidManualTxn(db: D1Database, id: string): Promise<void> {
  const txn = await requireTxn(db, id);
  if (txn.source === "manual" && txn.status === "void") return;
  assertTxnAction(txn, "void");
  const g = asReadChange(db, {
    entity: "transaction",
    id,
    read: txn,
    holds: OWNER_HOLDS,
    ...stateAsRead(txn),
    next: { status: "void" },
    also: "updated_at = ?, updated_by = 'user'",
    alsoBinds: [nowIso()],
    audit: { actor: "user", action: "void" },
  });
  await commitChange(db, g, { refuseMeanwhile: true });
}

/**
 * A 調整: the correction of a 交易's 分類 once its month is closed, or once an earlier 調整 moved it. Two 交易 dated
 * `today`, of opposite amounts, on the 交易's account, so they sum to 0 and its balance does not change: one reverses
 * the effective 分類, one books the new one. Starting from the effective 分類 is what makes corrections chain: a
 * second 調整 reverses the first one's 分類, never the 交易's own a second time. Its two statements, then the audit
 * entry, after the checks `correctionTo` (which allowed it) does not make: the reason, and today's month.
 */
async function adjustStatements(db: D1Database, t: StatedTxn, newCategory: string, reason: string, today: string): Promise<D1PreparedStatement[]> {
  const from = t.effective_category_code;
  if (!reason.trim()) throw new LedgerError("請填寫調整原因");
  // Both entries keep the reason as their 備註
  const tooLong = noteProblem(reason.trim());
  if (tooLong) throw tooLong;
  await assertOpen(db, today, "無法記調整");
  const now = nowIso();
  const mk = (amount: number, code: string, what: string) => {
    const id = ulid();
    const stmt = ownerTxnInsert(db, {
      id, account_id: t.account_id, txn_date: today, amount_cents: amount, payee_raw: t.payee_raw, payee_norm: t.payee_norm,
      description: `調整 ${t.txn_date} 的交易：${what}`, category_code: code, review_status: "confirmed", adjusts_txn_id: t.id, note: reason.trim(),
    }, now);
    return { id, stmt };
  };
  // The reversal is written first: trg_txn_adjust_chain (migration 0019) checks each against the 交易 as it stands then
  const reversal = mk(-t.amount_cents, from, `沖回 ${from}`);
  const rebook = mk(t.amount_cents, newCategory, `改記 ${newCategory}`);
  return [
    reversal.stmt,
    rebook.stmt,
    auditEntry(db, { actor: "user", action: "adjust", entity: "transaction", id: t.id, before: { category_code: from }, after: { category_code: newCategory, reason: reason.trim(), entries: [reversal.id, rebook.id] } }),
  ];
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
 * classified, with an audit entry that says why. For one an earlier version marked "fixed" without a 固定對應 (a
 * Treasury type). Written only if at that moment the 交易 is still open to automatic 分類, on 待分類, and as
 * the caller read it (`from`); returns whether it wrote.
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
    audit: { actor: "system", action: "void", before: { status: "pending" }, after: { status: "void", reason: "銀行查不到這筆交易" } },
  });
  return (await commitChange(db, g)) === "changed";
}
