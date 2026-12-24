// The 分類 engine sequences the stages: 固定對應 (src/classify/fixed.ts) → 規則 (src/rules.ts) → AI → the final check.
import { classifierItem, type ClassifierItem, type ClassifierTxn, type HintBy } from "../ai-view";
import { INTERNAL_TRANSFER, UNCATEGORIZED } from "../category-roles";
import { answerDropped, applyClassification, assertTxnAction, autoClassifiableSql, getTxn, releaseToAiQueue, txnStateSql, type CommitWith, type Txn } from "../ledger/write";
import { confirmedOfPayee } from "../ledger/query";
import { classifiedBy, isAi, isAiSql, ruleIdOf, type ClassifiedBy } from "../ledger/provenance";
import { isLarge } from "../ledger/review";
import { getCategories, type Category } from "../categories";
import { getSettings, type Settings } from "../settings";
import { conditionEnded, conditionHolds } from "../alerts";
import { mercuryFacts } from "../sync/mercury-facts";
import { carriesSalesTax, carriesSalesTaxSql, stripeFacts } from "../sync/stripe-facts";
import { fixedCategory, stripeFixedCategory } from "./fixed";
import { stripeDepositSide } from "./stripe-deposit";
import { activeRules, recordHit, type ActiveRules, type Rule } from "../rules";
import { msg, stored, type Value } from "../i18n";
import { LedgerError, saidBy } from "../lib/errors";

export interface AiResult {
  id: string;
  category_code: string;
  confidence: number;
  reason: string;
}
/** Classifies a batch of 交易. The items are what src/ai-view.ts lets leave; the 會計科目 are the active ones. */
export type AiClassifier = (items: ClassifierItem[], categories: Category[]) => Promise<{ model: string; results: AiResult[] }>;

interface Decision {
  code: string;
  /** Who decided: a 固定對應, a 規則 or the AI */
  by: ClassifiedBy;
  /** The 規則 says to confirm what it files */
  autoConfirm?: boolean;
  confidence?: number;
  reason?: string;
}

/**
 * The final check, on every automatic 分類. An AI 分類 always waits in 待確認: the AI suggests and the owner confirms
 * (docs/adr/0009-ai-suggests-owner-confirms.md); the 設定 page's 信心度門檻 and 確認筆數 only shape the 待確認 page. A
 * 固定對應 or a 規則 waits there too when its 會計科目 is one the owner always reviews, the amount reaches the 大額門檻,
 * or the payee is one of the owner's names; otherwise it passes, confirmed when the 規則 says so. A 會計科目 that is not
 * on the table or not active leaves the 交易 on 待分類.
 */
export function finalReview(txn: Pick<Txn, "amount_cents" | "payee_norm" | "payee_raw">, d: Decision, cats: Map<string, Category>, s: Pick<Settings, "large_amount_cents" | "owner_names">): { code: string; review: Txn["review_status"] } {
  const cat = cats.get(d.code);
  if (!cat || !cat.active) return { code: UNCATEGORIZED, review: "needs_review" };
  const payee = `${txn.payee_norm ?? ""} ${txn.payee_raw ?? ""}`.toUpperCase();
  const isOwner = s.owner_names.some((n) => n.trim() && payee.includes(n.trim().toUpperCase()));
  if (isAi(d.by) || cat.always_review || isLarge(txn.amount_cents, s) || isOwner) {
    return { code: d.code, review: "needs_review" };
  }
  return { code: d.code, review: d.autoConfirm ? "confirmed" : "auto" };
}

export interface ClassifyContext {
  cats: Map<string, Category>;
  settings: Settings;
  rules: ActiveRules;
}

/**
 * Passes a decision through the final check and writes it. The write holds the invariant itself (src/ledger/write.ts):
 * false means the 交易 was no longer open to it, and nothing was written.
 */
const applyDecision = (db: D1Database, txn: Txn, d: Decision, ctx: ClassifyContext, request?: { hint?: string } & CommitWith): Promise<boolean> => {
  const f = finalReview(txn, d, ctx.cats, ctx.settings);
  return applyClassification(db, txn, { code: f.code, review: f.review, by: d.by, confidence: d.confidence, reason: d.reason }, request);
};

/**
 * The one place an AI answer becomes a decision: the confidence clamped to 0–1 and the reason cut to 300 characters.
 * null when the answer names a 會計科目 that is not active: not a usable answer, for the queue (it tries again later)
 * and for 請 AI 重新分類 alike.
 */
function aiDecision(r: AiResult, model: string, ctx: ClassifyContext): Decision | null {
  if (!ctx.cats.get(r.category_code)?.active) return null;
  return {
    code: r.category_code,
    by: classifiedBy.ai(model),
    confidence: Math.min(1, Math.max(0, Number(r.confidence) || 0)),
    reason: String(r.reason).slice(0, 300),
  };
}

export async function loadContext(db: D1Database): Promise<ClassifyContext> {
  const [cats, settings, rules] = await Promise.all([getCategories(db), getSettings(db), activeRules(db)]);
  return { cats: new Map(cats.map((c) => [c.code, c])), settings, rules };
}

/**
 * What the first two stages decide for a 交易, from what is stored (what Mercury sent, in raw_json), so the answer is
 * the same on arrival and when 規則 are re-applied: its 固定對應, which always wins; else the first 規則 that matches.
 * null: neither stage applies, and the 交易 is left as it is. One nobody has classified goes to classifyQueueWithAI,
 * a Treasury 交易 whose type has no 固定對應 included. A Mercury deposit from Stripe a payout matches is the Mercury side
 * of it: 8000; one that none matches gets no 規則 while a Stripe account is in use (src/classify/stripe-deposit.ts).
 */
async function deterministicDecision(db: D1Database, txn: Txn, rules: ActiveRules): Promise<(Decision & { rule?: Rule }) | null> {
  const fixed = txn.source === "stripe" ? stripeFixedCategory(stripeFacts(txn.raw_json)) : fixedCategory(mercuryFacts(txn.raw_json));
  if (fixed) return { code: fixed, by: classifiedBy.fixed };
  const side = await stripeDepositSide(db, txn);
  if (side) return side === "payout" ? { code: INTERNAL_TRANSFER, by: classifiedBy.fixed } : null;
  // A Stripe payment with sales tax gets no 規則 (and no AI): it waits for the owner (ADR 0011 §11)
  if (carriesSalesTax(txn)) return null;
  const rule = rules.ruleFor(txn);
  if (rule) return { code: rule.category_code, by: classifiedBy.rule(rule.id), autoConfirm: !!rule.auto_confirm, rule };
  return null;
}

/** How many of the 交易 that wait the 規則 file at once, at most: each is two of the 1,000 calls D1 allows a request */
const MAX_REFILED = 100;
/** How many a run hands back to the AI's queue, at most (one call each, besides those it files and imports) */
const MAX_RELEASED = 50;

/**
 * An earlier version marked 交易 it left on 待分類 as filed, which kept them out of the AI's queue: a Treasury 交易 whose
 * type has no 固定對應 as "fixed", and one a 規則 matched that files nothing (to 待分類, or its 會計科目 was off) as that
 * 規則's. Each such 交易 still open to automatic 分類 goes through the stages again: a 規則 that matches it now files it;
 * otherwise it is handed back to the AI's queue (`releaseToAiQueue`), where it waits like any 待分類 交易. One in a closed
 * month is left as it is. Those over MAX_RELEASED wait for the next run.
 */
async function releaseHeld(db: D1Database, ctx: ClassifyContext): Promise<void> {
  const { results } = await db
    .prepare(`SELECT * FROM transactions WHERE ${autoClassifiableSql()} AND category_code = '${UNCATEGORIZED}' AND classified_by IS NOT NULL AND NOT ${isAiSql("classified_by")}`)
    .all<Txn>();
  let released = 0;
  for (const t of results) {
    if (released === MAX_RELEASED) break;
    const moved = (await deterministicDecision(db, t, ctx.rules))
      ? await classifyRow(db, t, ctx)
      : await releaseToAiQueue(db, t, stored(ruleIdOf(t.classified_by) ? msg("規則不再把交易留在待分類，改送 AI 建議分類") : msg("Treasury 的這個類型沒有固定對應，改送 AI 建議分類")));
    if (moved) released++;
  }
}

/**
 * Classifies a 交易 by its 固定對應, then the 規則 (deterministicDecision): when it is first 已入帳, and again when
 * a 規則 is added or changed while it waits in 待確認. Writes only a 分類 other than the one the 交易 has, or the same
 * by another decision, and counts a hit for the 規則 that wrote it: one that waits under this very decision waits for the
 * owner (its amount changed since, say), so deciding the same again does not pass it. Returns whether it wrote (a 交易 the
 * owner decided, or in a closed month, is left as it is).
 */
export async function classifyDeterministic(db: D1Database, txnId: string, ctx: ClassifyContext): Promise<boolean> {
  const txn = await getTxn(db, txnId);
  return !!txn && classifyRow(db, txn, ctx);
}

/** `classifyDeterministic`, of a 交易 already read. One changed since is left as it is. */
async function classifyRow(db: D1Database, txn: Txn, ctx: ClassifyContext): Promise<boolean> {
  const d = await deterministicDecision(db, txn, ctx.rules);
  if (!d) return false;
  const f = finalReview(txn, d, ctx.cats, ctx.settings);
  if (f.code === txn.category_code && d.by === txn.classified_by) return false;
  if (!(await applyClassification(db, txn, { code: f.code, review: f.review, by: d.by }))) return false;
  if (d.rule) await recordHit(db, d.rule);
  return true;
}

export const AI_MAX_ATTEMPTS = 3;
/** SQL condition: the AI was asked about the transactions row `t` as often as it is */
const triedOutSql = (t: string) => `${t}.ai_attempts >= ${AI_MAX_ATTEMPTS}`;

/**
 * After a 規則 is added or changed: classifies each 交易 still waiting in 待確認 again, in the same order as on
 * arrival. Returns how many it filed anew, at most MAX_REFILED: what is left of those in the AI's queue, which come last,
 * the next sync files before it asks the AI (`classifyQueueWithAI`).
 */
export async function reapplyRules(db: D1Database): Promise<number> {
  const ctx = await loadContext(db);
  const { results } = await db
    .prepare(
      `SELECT t.* FROM transactions t WHERE t.review_status = 'needs_review' AND ${autoClassifiableSql("t")}
       ORDER BY (t.classified_by IS NULL AND NOT ${triedOutSql("t")}), t.txn_date, t.id`,
    )
    .all<Txn>();
  let hits = 0;
  for (const t of results) {
    if (hits === MAX_REFILED) break;
    if (await classifyRow(db, t, ctx)) hits++;
  }
  return hits;
}

type QueuedTxn = Txn & ClassifierTxn;

/** The account columns a 交易 sent for 分類 carries; t is the transactions alias. */
const ACCOUNT_COLS = `(SELECT name FROM money_accounts WHERE id = t.account_id) AS account_name,
  (SELECT kind FROM money_accounts WHERE id = t.account_id) AS account_kind,
  (SELECT subtype FROM money_accounts WHERE id = t.account_id) AS account_subtype`;

/**
 * The item sent to the AI for one 交易 (shaped by src/ai-view.ts), with the 會計科目 the owner confirmed for the same
 * payee, most used first (`confirmedOfPayee`, which the 待確認 page's 規則 pre-check counts too).
 */
async function buildAiItem(db: D1Database, t: QueuedTxn, hint = "", hintBy?: HintBy): Promise<ClassifierItem> {
  const { results: hist } = await db
    .prepare(
      `SELECT code, COUNT(*) AS n FROM (SELECT h.category_code AS code FROM ${confirmedOfPayee("h", "?", "?")})
       GROUP BY code ORDER BY n DESC LIMIT 5`,
    )
    .bind(t.payee_norm, t.id)
    .all<{ code: string; n: number }>();
  return classifierItem(t, hist.map((h) => h.code), hint, hintBy);
}

/**
 * The owner pressed 請 AI 重新分類 (on 待確認 or a 交易's page), or confirmed the AI 指令's 提案 of it: asks the AI again
 * however many times it was tried, with a hint if any. `hintBy`: who wrote the hint, the owner unless it says the AI,
 * whose hint is sent as the AI's (`ClassifierItem.ai_hint`). Only for a 交易 `txnActions`' reclassify allows (已入帳,
 * not confirmed, in an open month, not a 調整, no sales tax), checked before the call so no call is wasted. Like every AI 分類, the
 * answer waits in 待確認 for the owner (`finalReview`). Returns the 交易 after. The owner's request is in the audit log
 * with the 分類.
 * If the owner confirmed or filed the 交易, or the month closed, while the AI was answering, the answer is dropped
 * (409, `answerDropped`). `commitWith` commits with the answer (`applyClassification`).
 */
export async function reclassifyWithAI(db: D1Database, classify: AiClassifier, id: string, hint = "", opts: { hintBy?: HintBy } & CommitWith = {}): Promise<Txn> {
  const t = await db
    .prepare(
      `SELECT t.*, ${ACCOUNT_COLS},
         ${txnStateSql("t")}
       FROM transactions t WHERE t.id = ?`,
    )
    .bind(id)
    .first<QueuedTxn & { locked: number; effective_category_code: string }>();
  if (!t) throw new LedgerError("找不到這筆交易", 404);
  assertTxnAction(t, "reclassify");

  const ctx = await loadContext(db);
  const item = await buildAiItem(db, t, hint, opts.hintBy);
  let out: Awaited<ReturnType<AiClassifier>>;
  try {
    out = await classify([item], [...ctx.cats.values()].filter((c) => c.active));
  } catch (e) {
    throw new LedgerError(msg("AI 分類失敗：{error}", { error: saidBy(e) }));
  }
  const r = out.results.find((x) => x.id === t.id);
  if (!r) throw new LedgerError("AI 沒有回這筆的結果，請再試一次");
  const d = aiDecision(r, out.model, ctx);
  if (!d) throw new LedgerError(msg("AI 回了不能用的分類 {code}，請再試一次", { code: r.category_code }));
  if (!(await applyDecision(db, t, d, ctx, { hint: item.user_hint ?? item.ai_hint, commitWith: opts.commitWith }))) {
    throw answerDropped();
  }
  return (await getTxn(db, id))!;
}
const BATCH_SIZE = 20;

/**
 * Sends the 已入帳 交易 nobody has classified to the AI in batches, one call per batch, so a history import does not
 * flood the API; first it hands back the 交易 an earlier version kept out of the queue (`releaseHeld`). One that a
 * 固定對應 or a 規則 files is filed by it and not sent: there were more than `reapplyRules` files at once, or the request
 * that recorded it ended before it got there. When the AI fails, or its answer for a 交易 is missing or unusable, the 交易
 * stays on 待分類 and 待確認 and is tried again next time, up to 3 times: then it is the owner's (`given_up`). An answer
 * for a 交易 that was filed or confirmed, or whose month closed, while the AI was answering is dropped (counted in neither
 * classified nor failed). `error`: why the AI did not answer, when it did not.
 */
export async function classifyQueueWithAI(
  db: D1Database,
  classify: AiClassifier,
  maxBatches = 5,
): Promise<{ classified: number; failed: number; remaining: number; given_up: number; error?: Value }> {
  const ctx = await loadContext(db);
  await releaseHeld(db, ctx);
  const activeCats = [...ctx.cats.values()].filter((c) => c.active);
  let classified = 0;
  let failed = 0;
  let answered = false;
  let error: Value | undefined;
  // A Stripe payment with sales tax is never sent (ADR 0011 §11)
  const unfiledSql = `FROM transactions t WHERE ${autoClassifiableSql("t")} AND t.classified_by IS NULL AND t.category_code = '${UNCATEGORIZED}' AND NOT ${carriesSalesTaxSql("t")}`;

  // One the 規則 file takes no time of the AI's: they do not count as a batch, but as calls to D1
  let left = Math.max(MAX_REFILED, maxBatches * BATCH_SIZE);
  for (let sent = 0; sent < maxBatches && left > 0; ) {
    const { results: queued } = await db
      .prepare(`SELECT t.*, ${ACCOUNT_COLS} ${unfiledSql} AND NOT ${triedOutSql("t")} ORDER BY t.ai_attempts, t.txn_date LIMIT ${BATCH_SIZE}`)
      .all<QueuedTxn>();
    if (!queued.length) break;
    left -= queued.length;
    const batch: QueuedTxn[] = [];
    for (const t of queued) {
      if (await classifyRow(db, t, ctx)) classified++;
      else batch.push(t);
    }
    if (!batch.length) continue;
    sent++;

    const items: ClassifierItem[] = [];
    for (const t of batch) items.push(await buildAiItem(db, t));

    const ids = batch.map((t) => t.id);
    const bump = () => db.prepare(`UPDATE transactions SET ai_attempts = ai_attempts + 1 WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).run();
    let out: Awaited<ReturnType<AiClassifier>>;
    try {
      out = await classify(items, activeCats);
    } catch (e) {
      await bump();
      failed += batch.length;
      error = saidBy(e);
      await conditionHolds(db, "ai_failed", null, msg("AI 分類失敗：{error}。交易已留在待確認。", { error }));
      break;
    }
    await bump();
    answered = true;
    const byId = new Map(out.results.map((r) => [r.id, r]));
    for (const t of batch) {
      const r = byId.get(t.id);
      const d = r && aiDecision(r, out.model, ctx);
      if (!d) failed++;
      else if (await applyDecision(db, t, d, ctx)) classified++;
    }
  }
  // The AI answered again: an earlier failure no longer holds. A round that sent nothing says nothing either way.
  if (answered && !error) await conditionEnded(db, "ai_failed", null);
  const { n, given_up } = (await db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(${triedOutSql("t")}), 0) AS given_up ${unfiledSql}`).first<{ n: number; given_up: number }>())!;
  return { classified, failed, remaining: n - given_up, given_up, ...(error ? { error } : {}) };
}
