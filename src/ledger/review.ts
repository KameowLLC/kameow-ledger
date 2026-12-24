// The 待確認 card: who is 大額, which AI 分類 the AI is unsure of, when 「這個對象以後都這樣分」 starts checked and when
// a card is 有把握 (docs/adr/0009-ai-suggests-owner-confirms.md, docs/adr/0010-confirm-the-sure-cards-at-once.md), the
// cards themselves, and the owner's 確認: 儲存並確認 on a 交易's page and 確認 on 待確認 both come here.
import { UNCATEGORIZED } from "../category-roles";
import { changedSince, type DecidedOn } from "../lib/audit";
import { LedgerError } from "../lib/errors";
import { upsertPayeeRule } from "../rules";
import type { Settings } from "../settings";
import { mercuryFacts } from "../sync/mercury-facts";
import { isAi, isAiSql } from "./provenance";
import { NEEDS_REVIEW, ROW_COLS, ROW_FROM, confirmedOfPayee, rowInWords, type TxnRowData } from "./query";
import { correctCategory, getTxn, txnShown, type Txn } from "./write";

/** The 設定 that shape the 待確認 page. */
export type ReviewSettings = Pick<Settings, "confidence_threshold" | "ai_trust_min_confirmed" | "large_amount_cents">;

/** 大額: at or above the 大額門檻, either way. A 大額 交易 always waits in 待確認 and is never 有把握. */
export const isLarge = (amountCents: number, s: Pick<Settings, "large_amount_cents">) => Math.abs(amountCents) >= s.large_amount_cents;

type CardFacts = Pick<Txn, "amount_cents" | "category_code" | "payee_norm" | "raw_json" | "classified_by" | "ai_confidence">;

/** 「AI 沒把握」: an AI 分類 below the 信心度門檻. */
const aiUnsure = (t: CardFacts, s: ReviewSettings) => isAi(t.classified_by) && t.ai_confidence != null && t.ai_confidence < s.confidence_threshold;
/** `aiUnsure` in SQL, for the page's order; t is the transactions alias, and the one ? binds the 信心度門檻. */
const aiUnsureSql = (t: string) => `${isAiSql(`${t}.classified_by`)} AND ${t}.ai_confidence < ?`;

/**
 * What the page shows on a card, given how often the owner confirmed the card's 分類 for its payee:
 * - `ai_unsure`: 「AI 沒把握」, listed first;
 * - `precheck_rule`: 「這個對象以後都這樣分」 starts checked: the owner confirmed it at least 確認筆數 times (0: never).
 *   Never on 待分類, with no payee, or on a Treasury 交易, whose payee is the account itself, so its 規則 would file
 *   every Treasury type with no 固定對應 alike (a 規則 by 交易類型 fits those, on the 規則 page);
 * - `ai_sure`: 有把握: the AI's and the owner's history agree (an AI 分類 at or above the 門檻, pre-checked) on a
 *   交易 that is not 大額. 確認全部有把握的 confirms those cards at once.
 */
export function cardPolicy(t: CardFacts, payeeConfirmed: number, s: ReviewSettings): { ai_unsure: boolean; precheck_rule: boolean; ai_sure: boolean } {
  const ai_unsure = aiUnsure(t, s);
  const precheck_rule = !!t.payee_norm && t.category_code !== UNCATEGORIZED && !mercuryFacts(t.raw_json).isTreasury && s.ai_trust_min_confirmed > 0 && payeeConfirmed >= s.ai_trust_min_confirmed;
  const ai_sure = precheck_rule && isAi(t.classified_by) && t.ai_confidence != null && !ai_unsure && !isLarge(t.amount_cents, s);
  return { ai_unsure, precheck_rule, ai_sure };
}

/** A card on the 待確認 page: the 交易 and its `cardPolicy`. */
export type ReviewRow = TxnRowData & ReturnType<typeof cardPolicy>;

type ReviewRowData = TxnRowData & { ai_unsure: number; payee_confirmed: number };
/** The row columns, plus `ai_unsure` (1 or 0; binds the 信心度門檻) and how often the payee was confirmed on this 分類. */
const REVIEW_SQL = `SELECT ${ROW_COLS},
  CASE WHEN ${aiUnsureSql("t")} THEN 1 ELSE 0 END AS ai_unsure,
  (SELECT COUNT(*) FROM ${confirmedOfPayee("h", "t.payee_norm", "t.id")} AND h.category_code = t.category_code) AS payee_confirmed
  ${ROW_FROM}`;

const reviewRow = ({ ai_unsure: _sorted, payee_confirmed, ...t }: ReviewRowData, s: ReviewSettings): ReviewRow => ({ ...rowInWords(t), ...cardPolicy(t, payee_confirmed, s) });

/**
 * The 待確認 page's orders. The two date orders list the cards the AI is unsure of first, each part in date order; the
 * two confidence orders put every card where its confidence is, and a card with none (not the AI's) last.
 */
const REVIEW_ORDER = {
  new: "ai_unsure DESC, t.txn_date DESC, t.id DESC",
  old: "ai_unsure DESC, t.txn_date ASC, t.id ASC",
  low: "t.ai_confidence IS NULL, t.ai_confidence ASC, t.txn_date DESC, t.id DESC",
  high: "t.ai_confidence IS NULL, t.ai_confidence DESC, t.txn_date DESC, t.id DESC",
} as const;
export type ReviewSort = keyof typeof REVIEW_ORDER;
export const REVIEW_SORTS = Object.keys(REVIEW_ORDER) as ReviewSort[];
export const REVIEW_LIMIT = 100;

/**
 * The 交易 waiting in 待確認, as the page's cards, in the order `sort` names (newest first when it names none). The card
 * of the 交易 `first`, which the owner came for, is before the others, so it is there however many wait.
 */
export async function reviewQueue(db: D1Database, asked: { sort?: string; first?: string }, s: ReviewSettings, limit = REVIEW_LIMIT): Promise<{ sort: ReviewSort; rows: ReviewRow[] }> {
  const key: ReviewSort = asked.sort && Object.hasOwn(REVIEW_ORDER, asked.sort) ? (asked.sort as ReviewSort) : "new";
  const { results } = await db
    .prepare(`${REVIEW_SQL} WHERE ${NEEDS_REVIEW} ORDER BY t.id = ? DESC, ${REVIEW_ORDER[key]} LIMIT ?`)
    .bind(s.confidence_threshold, asked.first ?? "", limit)
    .all<ReviewRowData>();
  return { sort: key, rows: results.map((r) => reviewRow(r, s)) };
}

/** One 交易 as a 待確認 card (after 請 AI 重新分類 replaced it); null when there is no such 交易. */
export async function getReviewRow(db: D1Database, id: string, s: ReviewSettings): Promise<ReviewRow | null> {
  const r = await db.prepare(`${REVIEW_SQL} WHERE t.id = ?`).bind(s.confidence_threshold, id).first<ReviewRowData>();
  return r && reviewRow(r, s);
}

/** The other cards of a card's payee, by id: what a 規則 made on that card (「這個對象以後都這樣分」) files too. */
export async function payeeCards(db: D1Database, id: string, s: ReviewSettings): Promise<Map<string, ReviewRow>> {
  const { results } = await db
    .prepare(`${REVIEW_SQL} WHERE ${NEEDS_REVIEW} AND t.id != ? AND t.payee_norm != '' AND t.payee_norm = (SELECT payee_norm FROM transactions WHERE id = ?)`)
    .bind(s.confidence_threshold, id, id)
    .all<ReviewRowData>();
  return new Map(results.map((r) => [r.id, reviewRow(r, s)]));
}

export interface ReviewInput {
  /** The 會計科目 to file it under; empty or missing keeps the current one */
  category_code?: string;
  /** Changes the note only when given (an empty string clears it) */
  note?: string;
  /** Use this 會計科目 for the payee from now on: saved as a 規則 and applied to the payee's other 交易 in 待確認 */
  make_rule?: boolean;
}

/**
 * Files (if a 會計科目 is given), notes (if given) and confirms the 交易 in one commit with one audit entry, then, when
 * asked, makes the payee a 規則. Refused, with nothing written, while it would stay on 待分類 and in a closed month,
 * and when the 交易 is no longer as `decidedOn` says the caller saw it. The 規則 is for the payee the caller saw, so with
 * one asked for, another payee by now is refused also when the 交易 itself is confirmed that way already.
 */
export async function reviewTxn(db: D1Database, id: string, input: ReviewInput = {}, decidedOn: DecidedOn = {}): Promise<Txn> {
  const correct = (seen: DecidedOn) => correctCategory(db, id, { category_code: input.category_code || undefined, note: input.note }, { decidedOn: seen });
  const forRule = input.make_rule ? await getTxn(db, id) : null;
  if (!forRule) return (await correct(decidedOn)).txn;
  const payee = { payee: forRule.payee_raw };
  const another = "payee" in decidedOn && changedSince("transaction", { payee: decidedOn.payee }, payee);
  if (another) throw another;
  const { txn } = await correct({ ...decidedOn, ...payee });
  await upsertPayeeRule(db, forRule.payee_norm, txn.category_code);
  return txn;
}

/** What 確認全部有把握的 sends, as JSON: the 有把握 cards the page shows, each with what the card shows (`txnShown`). */
export const sureItems = (rows: ReviewRow[]) => JSON.stringify(rows.filter((t) => t.ai_sure).map((t) => ({ id: t.id, ...txnShown(t) })));
/** The same, read back: what is not one of them as an item with no 交易; nothing at all when it is not a list. */
function sentItems(sent: string): (DecidedOn & { id: string })[] {
  try {
    const list: unknown = JSON.parse(sent);
    return Array.isArray(list) ? list.map((x: { id?: unknown } | null) => ({ ...x, id: typeof x?.id === "string" ? x.id : "" })) : [];
  } catch {
    return [];
  }
}

/**
 * 確認全部有把握的 (docs/adr/0010-confirm-the-sure-cards-at-once.md): confirms the cards the page showed (`sent`, as
 * `sureItems` wrote it), each on the 分類 it showed, through reviewTxn, so each is the same commit and audit entry as
 * its own 確認. It makes no 規則. A card that changed since (another 分類, amount or payee, no longer 有把握, a closed
 * month, gone) or an item that is not one is skipped, not confirmed: the owner looks at it on its own. The write holds
 * the card as it was judged here (`decidedOn`), so a change that lands after the judgement is skipped too. A card
 * confirmed meanwhile, by itself or by a 規則 another card made, is neither: there is nothing left to do or to look at.
 */
export async function confirmSure(db: D1Database, sent: string, s: ReviewSettings): Promise<{ confirmed: number; skipped: number }> {
  const items = sentItems(sent);
  let confirmed = 0;
  let already = 0;
  for (const { id, ...shown } of items) {
    const row = await getReviewRow(db, id, s);
    if (row?.review_status === "confirmed") already++;
    if (!row || row.status !== "posted" || row.review_status !== "needs_review" || !row.ai_sure || changedSince("transaction", shown, txnShown(row))) continue;
    try {
      const { status, review_status, classified_by, ai_confidence, note } = row;
      await reviewTxn(db, id, { category_code: row.category_code }, { ...txnShown(row), status, review_status, classified_by, ai_confidence, note });
      confirmed++;
    } catch (e) {
      if (!(e instanceof LedgerError)) throw e;
    }
  }
  return { confirmed, skipped: items.length - confirmed - already };
}
