// Queries on 交易: what a 交易 row looks like, the list's filters, the exports, so that no caller writes a WHERE of its
// own. The 待確認 cards are src/ledger/review.ts.
// One 交易 with what surrounds it (`txnWithSurroundings`) is read here once for the 交易明細 page and the AI's get_txn.
import { msg, said, say } from "../i18n";
import { auditHistory, type AuditRow } from "../lib/audit";
import { LedgerError } from "../lib/errors";
import { listReceipts, type Receipt } from "../receipts";
import { mercuryFacts } from "../sync/mercury-facts";
import { STRIPE_DESCRIPTION, descriptionInWords } from "../sync/stripe-facts";
import { accountTypeLabel, type Account } from "./accounts";
import { countedNow, ownTxnSql } from "./readings";
import { txnActions, txnStateSql, type Txn, type TxnAction } from "./write";

/**
 * A 交易 as the lists and exports show it: the 交易, its account's name, its month's lock and its effective 分類
 * (`txnStateSql`: what the action rules read), and its number of 收據. The account names and the descriptions the ledger
 * gives (股東代墊, Stripe 手續費) read in the language of now.
 */
export type TxnRowData = Txn & { account_name: string; locked: number; effective_category_code: string; receipts: number };

export const ROW_COLS = `t.*, a.name AS account_name,
  ${txnStateSql("t")},
  (SELECT COUNT(*) FROM receipts r WHERE r.txn_id = t.id) AS receipts`;
export const ROW_FROM = "FROM transactions t JOIN money_accounts a ON a.id = t.account_id";
const ROW_SQL = `SELECT ${ROW_COLS} ${ROW_FROM}`;
export const rowInWords = <R extends Pick<TxnRowData, "account_name" | "source" | "description">>(r: R): R => ({ ...r, account_name: said(r.account_name), description: descriptionInWords(r) });

/** 「待確認」的定義：已入帳、還沒確認分類。t 是 transactions 的別名。 */
export const NEEDS_REVIEW = "t.status = 'posted' AND t.review_status = 'needs_review'";

/** The most 交易 one export from a page holds: a Worker holds them all in memory */
const EXPORT_LIMIT = 20000;
export const PAGE_SIZE = 50;

/**
 * 交易列表的篩選條件（就是網址參數）。看不懂的值當作沒給。
 * status 沒給時不含作廢的交易；all 才全部列出。
 */
export interface TxnFilter {
  from?: string;
  to?: string;
  category?: string;
  account?: string;
  /** Several accounts, by id with a comma between: those of one name, which is how the AI 指令 says which */
  accounts?: string;
  /** 在對象、描述、備註裡找這段文字 */
  q?: string;
  direction?: string;
  review?: string;
  receipt?: string;
  status?: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function whereOf(q: TxnFilter) {
  const where: string[] = [];
  const binds: unknown[] = [];
  const add = (sql: string, ...v: unknown[]) => (where.push(sql), binds.push(...v));
  if (DAY.test(q.from ?? "")) add("t.txn_date >= ?", q.from);
  if (DAY.test(q.to ?? "")) add("t.txn_date <= ?", q.to);
  if (q.category) add("t.category_code = ?", q.category);
  if (q.account) add("t.account_id = ?", q.account);
  if (q.accounts) add("t.account_id IN (SELECT value FROM json_each(?))", JSON.stringify(q.accounts.split(",")));
  if (q.q) {
    const like = `%${q.q.replace(/[\\%_]/g, "\\$&")}%`;
    // A description the ledger gives is found by the words it is shown with
    const given = Object.values(STRIPE_DESCRIPTION).filter((d) => say(d).toLowerCase().includes(q.q!.toLowerCase()));
    add("(t.payee_raw LIKE ? ESCAPE '\\' OR t.description LIKE ? ESCAPE '\\' OR t.note LIKE ? ESCAPE '\\' OR t.description IN (SELECT value FROM json_each(?)))", like, like, like, JSON.stringify(given));
  }
  if (q.direction === "in") add("t.amount_cents > 0");
  if (q.direction === "out") add("t.amount_cents < 0");
  if (q.review === "needs_review") add(NEEDS_REVIEW);
  if (["auto", "confirmed"].includes(q.review ?? "")) add("t.review_status = ?", q.review);
  // Neither of a 調整's two rows can have a 收據 of its own: the 交易 it corrects has it, or misses it
  if (q.receipt === "missing") add(`NOT EXISTS (SELECT 1 FROM receipts r WHERE r.txn_id = t.id) AND ${ownTxnSql("t")}`);
  if (q.receipt === "has") add("EXISTS (SELECT 1 FROM receipts r WHERE r.txn_id = t.id)");
  if (["pending", "posted", "void"].includes(q.status ?? "")) add("t.status = ?", q.status);
  else if (q.status !== "all") add("t.status != 'void'");
  return { where: where.length ? "WHERE " + where.join(" AND ") : "", binds };
}

export async function getTxnRow(db: D1Database, id: string): Promise<TxnRowData | null> {
  const r = await db.prepare(`${ROW_SQL} WHERE t.id = ?`).bind(id).first<TxnRowData>();
  return r && rowInWords(r);
}

export interface TxnPage {
  rows: TxnRowData[];
  hasNext: boolean;
  /**
   * All the 交易 the filter finds, not only this page: how many, and of the 已入帳 ones the money in, the money out
   * (negative) and what the 調整 rows add up to. A 調整 moves an amount to another 會計科目, not money, so it is in
   * neither of the first two; the three together are the sum of the list as booked, which a line of the P&L links to.
   */
  totals: { n: number; inflow: number; outflow: number; adjustments: number };
}

/** 交易列表的一頁，新的在前。 */
export async function listTxns(db: D1Database, q: TxnFilter, page = 1, pageSize = PAGE_SIZE): Promise<TxnPage> {
  const f = whereOf(q);
  const pageNo = Math.max(1, Math.floor(page) || 1);
  const [rows, totals] = await Promise.all([
    db.prepare(`${ROW_SQL} ${f.where} ORDER BY t.txn_date DESC, t.id DESC LIMIT ? OFFSET ?`).bind(...f.binds, pageSize + 1, (pageNo - 1) * pageSize).all<TxnRowData>(),
    db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN ${ownTxnSql("t")} THEN MAX(t.amount_cents, 0) END) FILTER (WHERE t.status = 'posted'), 0) AS inflow,
           COALESCE(SUM(CASE WHEN ${ownTxnSql("t")} THEN MIN(t.amount_cents, 0) END) FILTER (WHERE t.status = 'posted'), 0) AS outflow,
           COALESCE(SUM(CASE WHEN ${ownTxnSql("t")} THEN 0 ELSE t.amount_cents END) FILTER (WHERE t.status = 'posted'), 0) AS adjustments
         FROM transactions t ${f.where}`,
      )
      .bind(...f.binds)
      .first<TxnPage["totals"]>(),
  ]);
  return { rows: rows.results.slice(0, pageSize).map(rowInWords), hasNext: rows.results.length > pageSize, totals: totals ?? { n: 0, inflow: 0, outflow: 0, adjustments: 0 } };
}

/** How many 交易 a filter finds: the figure on a tab of the 交易 page. */
export async function countTxns(db: D1Database, q: TxnFilter): Promise<number> {
  const f = whereOf(q);
  return (await db.prepare(`SELECT COUNT(*) AS n FROM transactions t ${f.where}`).bind(...f.binds).first<{ n: number }>())?.n ?? 0;
}

/** All the 交易 a filter finds, oldest first (at most `limit` of them, when given). */
async function txnsOldestFirst(db: D1Database, q: TxnFilter, limit = -1): Promise<TxnRowData[]> {
  const f = whereOf(q);
  return (await db.prepare(`${ROW_SQL} ${f.where} ORDER BY t.txn_date, t.id LIMIT ?`).bind(...f.binds, limit).all<TxnRowData>()).results.map(rowInWords);
}

/** All the 交易 a filter finds, oldest first, for an export. Refused when there are more than `limit`: never a part of them. */
export async function exportTxns(db: D1Database, q: TxnFilter, limit = EXPORT_LIMIT): Promise<TxnRowData[]> {
  const found = await txnsOldestFirst(db, q, limit + 1);
  if (found.length > limit) throw new LedgerError(msg("一次最多匯出 {limit} 筆，選一段比較短的期間再匯出", { limit }));
  return found;
}

/** The 已入帳 交易 of a period, oldest first, for its archive: all of them, however many, as no shorter period can be asked for. */
export const postedBetween = (db: D1Database, from: string, to: string) => txnsOldestFirst(db, { from, to, status: "posted" });

/**
 * SQL, a FROM with its WHERE: the 交易 `h` the owner confirmed for the payee `payee` (an SQL expression), other than the
 * 交易 `self`, as they count now (`countedNow`), so one a 調整 moved counts where the owner moved it. This is the
 * history the AI is sent with a 交易 (src/classify/engine.ts) and the one the 待確認 page's 規則 pre-check counts.
 */
export const confirmedOfPayee = (h: string, payee: string, self: string) =>
  `${countedNow(h)} WHERE ${h}.payee_norm = ${payee} AND ${h}.payee_norm != '' AND ${h}.review_status = 'confirmed' AND ${h}.id != ${self}`;

/**
 * How many 交易 wait in 待確認 and how much money they move: the whole queue, not only the cards the page shows. Money in
 * and money out both count, so a deposit does not cancel a payment.
 */
export async function reviewTotal(db: D1Database): Promise<{ count: number; cents: number }> {
  const r = await db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(ABS(t.amount_cents)), 0) AS cents FROM transactions t WHERE ${NEEDS_REVIEW}`).first<{ count: number; cents: number }>();
  return { count: r?.count ?? 0, cents: r?.cents ?? 0 };
}

export async function countNeedsReview(db: D1Database): Promise<number> {
  return (await db.prepare(`SELECT COUNT(*) AS n FROM transactions t WHERE ${NEEDS_REVIEW}`).first<{ n: number }>())?.n ?? 0;
}

/** 和這筆有關的交易：轉帳的另一邊、被調整的原交易、這筆的調整分錄。 */
export interface RelatedTxn {
  id: string;
  external_id: string | null;
  txn_date: string;
  amount_cents: number;
  category_code: string;
  payee_raw: string | null;
  description: string | null;
}

const RELATED_COLS = "id, external_id, txn_date, amount_cents, category_code, payee_raw, description";

export async function relatedTxns(db: D1Database, t: Pick<Txn, "id" | "linked_txn_id" | "adjusts_txn_id">): Promise<RelatedTxn[]> {
  const { results } = await db
    .prepare(`SELECT ${RELATED_COLS} FROM transactions WHERE adjusts_txn_id = ?1 OR id = ?2 OR id = ?3 ORDER BY id`)
    .bind(t.id, t.linked_txn_id ?? "", t.adjusts_txn_id ?? "")
    .all<RelatedTxn>();
  return results;
}

/** 用 Mercury 的交易 ID 找本系統的交易；沒匯入的就不在結果裡。 */
export async function txnsByExternalId(db: D1Database, externalIds: string[]): Promise<RelatedTxn[]> {
  if (!externalIds.length) return [];
  const { results } = await db
    .prepare(`SELECT ${RELATED_COLS} FROM transactions WHERE source = 'mercury' AND external_id IN (${externalIds.map(() => "?").join(",")})`)
    .bind(...externalIds)
    .all<RelatedTxn>();
  return results;
}

/** The 交易 Mercury says are related to this one (e.g. a fee rebate) and are already in the ledger, with Mercury's relation kind. */
export async function relatedMercuryTxns(db: D1Database, t: Pick<Txn, "source" | "raw_json">): Promise<(RelatedTxn & { kind: string })[]> {
  const rel = t.source === "mercury" ? mercuryFacts(t.raw_json).related : [];
  const found = await txnsByExternalId(db, rel.map((r) => r.id));
  return found.map((x) => ({ ...x, kind: rel.find((r) => r.id === x.external_id)?.kind ?? "" }));
}

// ---- A 交易 and what surrounds it ----

/** A 交易 with what the 交易明細 page and the AI 指令's get_txn show around it; each shapes it for its reader. */
export interface TxnWithSurroundings {
  t: TxnRowData;
  /** Its account's type in full, e.g. 公司信用卡 */
  accountType: string;
  /** The other side of a transfer, the 交易 this one adjusts, and the 調整 of this one */
  related: RelatedTxn[];
  /** The 交易 Mercury says are related (a fee rebate, say) that are in this ledger, with Mercury's relation kind */
  relatedMercury: (RelatedTxn & { kind: string })[];
  /** Its 收據, the first uploaded first */
  receipts: Receipt[];
  /** Its 修改紀錄, newest first */
  history: AuditRow[];
  /** What can be done with it now */
  can: Record<TxnAction, boolean>;
}

/**
 * 交易 `id` and what surrounds it: one read of the 交易 (its account's type comes from the same join as every row's
 * account name), then one round of the rest. null when there is no such 交易. `history`: how many 修改紀錄 entries to
 * read, newest first (auditHistory's default when not given).
 */
export async function txnWithSurroundings(db: D1Database, id: string, opts: { history?: number } = {}): Promise<TxnWithSurroundings | null> {
  const found = await db
    .prepare(`SELECT ${ROW_COLS}, a.kind AS account_kind, a.subtype AS account_subtype ${ROW_FROM} WHERE t.id = ?`)
    .bind(id)
    .first<TxnRowData & { account_kind: Account["kind"]; account_subtype: Account["subtype"] }>();
  if (!found) return null;
  const { account_kind: kind, account_subtype: subtype, ...t } = rowInWords(found);
  const [related, relatedMercury, receipts, history] = await Promise.all([
    relatedTxns(db, t),
    relatedMercuryTxns(db, t),
    listReceipts(db, id),
    auditHistory(db, "transaction", id, opts.history),
  ]);
  return { t, accountType: accountTypeLabel({ kind, subtype }), related, relatedMercury, receipts, history, can: txnActions(t) };
}
