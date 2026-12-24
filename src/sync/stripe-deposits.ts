// Putting right the Mercury deposits from Stripe already filed as income (ADR 0011 §13). Before Stripe was
// connected, a Stripe payout reached the ledger only as a Mercury deposit, usually filed as income; now the income is
// in the Stripe account, so a deposit that is the Mercury side of a payout counts it twice. Once the Stripe history is
// imported, each such deposit filed as anything but 8000 is put right once, with the owner's confirmation:
// - month open: back to 待確認 with 8000 suggested (returnToReview in src/ledger/write.ts, with its audit entry);
// - month closed, or already moved by a 調整: an 調整 to 8000 proposed on its page, through the stripe_deposit_adjust
//   警示; the owner confirms it with the page's 調整 form (the same route and checks as any 調整).
// stripe_deposit_fixes records each deposit put right, so it is not done again after the owner decides otherwise.
// Deposits nothing has filed yet (待分類, or only an AI suggestion) are the 分類 engine's (fileWaitingDeposits).
// Which deposit matches which payout is src/classify/stripe-deposit.ts; this file is what follows once Stripe 交易 are
// recorded, by the sync or the webhook (stripeTxnsRecorded).
import { alertOpen, eventHappened, openAlerts, resolveAlertById } from "../alerts";
import { INTERNAL_TRANSFER, UNCATEGORIZED } from "../category-roles";
import { classifyDeterministic, type ClassifyContext } from "../classify/engine";
import { awaitsFiling, awaitsFilingSql, isStripeDeposit, maybeStripeDepositSql, payoutsForDeposit } from "../classify/stripe-deposit";
import { classifiedBy } from "../ledger/provenance";
import { CHANGED_SQL } from "../lib/audit";
import { importedSql } from "../ledger/accounts";
import { ownTxnSql } from "../ledger/readings";
import { autoClassifiableSql, correctionFor, returnToReview, txnStateSql, type Txn } from "../ledger/write";
import { msg, say, stored } from "../i18n";
import { LedgerError } from "../lib/errors";
import { fmtMoney, nowIso } from "../lib/util";

/** Why the deposit is sent back, kept with it (shown as the 分類's reason on 待確認) and in the audit entry */
const STRIPE_DEPOSIT_REASON = msg("這筆是 Stripe 撥款到 Mercury（內部轉帳）：收入已經記在 Stripe 帳戶，記成收入會算兩次，建議改記 8000。");

type Deposit = Txn & { locked: number; effective_category_code: string };

/**
 * What follows once Stripe 交易 are recorded, by the sync or the webhook (ADR 0011 §12–§13). When any was inserted, a
 * Mercury deposit from Stripe that arrived before its payout was read is the Mercury side of it now
 * (fileWaitingDeposits). Once every Stripe account's history is imported, the deposits already filed as income are put
 * right, with the owner (putRightStripeDeposits).
 */
export async function stripeTxnsRecorded(db: D1Database, ctx: ClassifyContext, inserted: number): Promise<void> {
  if (inserted) await fileWaitingDeposits(db, ctx);
  if (await stripeHistoryImported(db)) await putRightStripeDeposits(db);
}

/** Every active Stripe account has been read to its oldest balance transaction (and there is one). */
async function stripeHistoryImported(db: D1Database): Promise<boolean> {
  const r = await db
    .prepare(`SELECT COUNT(*) AS n, SUM(${importedSql("a")}) AS imported FROM money_accounts a WHERE a.source = 'stripe' AND a.active = 1`)
    .first<{ n: number; imported: number | null }>();
  return !!r?.n && r.imported === r.n;
}

/**
 * Each Mercury deposit from Stripe that nothing has filed yet (awaitsFiling) and is still open to automatic 分類 goes
 * through the 分類 stages again, so one that arrived before its payout was read is filed 8000 now. Returns how many it
 * filed.
 */
async function fileWaitingDeposits(db: D1Database, ctx: ClassifyContext): Promise<number> {
  const { results } = await db
    .prepare(`SELECT t.* FROM transactions t WHERE ${maybeStripeDepositSql("t")} AND t.category_code != '${INTERNAL_TRANSFER}' AND ${autoClassifiableSql("t")} AND ${awaitsFilingSql("t")}`)
    .all<Txn>();
  let filed = 0;
  for (const t of results) if (isStripeDeposit(t) && (await classifyDeterministic(db, t.id, ctx))) filed++;
  return filed;
}

/** Puts right each deposit from Stripe filed as something other than 8000 that matches a payout. Returns the counts. */
export async function putRightStripeDeposits(db: D1Database): Promise<{ reopened: number; proposed: number }> {
  const { results } = await db
    .prepare(
      `SELECT t.*, ${txnStateSql("t")} FROM transactions t
       WHERE ${maybeStripeDepositSql("t")} AND t.status = 'posted' AND ${ownTxnSql("t")}
         AND NOT EXISTS (SELECT 1 FROM stripe_deposit_fixes f WHERE f.txn_id = t.id)
       ORDER BY t.txn_date, t.id`,
    )
    .all<Deposit>();
  let reopened = 0;
  let proposed = 0;
  for (const t of results) {
    if (!isStripeDeposit(t) || [INTERNAL_TRANSFER, UNCATEGORIZED].includes(t.effective_category_code)) continue;
    const how = correctionFor(t);
    // Not filed yet by a 規則 or the owner, in an open month: the 分類 engine files it. An AI suggestion the owner
    // confirmed keeps classified_by 'ai:…' and is put right here.
    if (how === "edit" && awaitsFiling(t)) continue;
    if (typeof how !== "string") continue;
    const [payout] = await payoutsForDeposit(db, t);
    if (!payout) continue;
    const mark = (action: "reopened" | "proposed", when = "") =>
      db.prepare(`INSERT INTO stripe_deposit_fixes (txn_id, payout_txn_id, action, created_at) SELECT ?, ?, ?, ? ${when}`).bind(t.id, payout, action, nowIso());
    if (how === "edit") {
      try {
        await returnToReview(db, t, { code: INTERNAL_TRANSFER, by: classifiedBy.fixed, reason: stored(STRIPE_DEPOSIT_REASON) }, { commitWith: [mark("reopened", `WHERE ${CHANGED_SQL}`)] });
        reopened++;
      } catch (e) {
        // Filed or moved meanwhile (the owner, the sync): nothing was written, and the next run looks again
        if (!(e instanceof LedgerError && e.status === 409)) throw e;
      }
    } else {
      // The 警示 first: the row that says it was done is written only once the owner can see the proposal
      await eventHappened(db, "stripe_deposit_adjust", t.id, msg("{date} 從 Stripe 收到的 {amount} 是 Stripe 撥款到 Mercury（內部轉帳），卻記成 {code}：收入已經記在 Stripe 帳戶，這樣會算兩次。{why}，建議用調整改成 8000，在這筆交易的頁面確認；要維持原本的分類，就把這個警示標成已處理。", {
        date: t.source_date, amount: fmtMoney(t.amount_cents), code: t.effective_category_code, why: msg(t.locked ? "那個月已關帳" : "這筆交易已經用調整改過分類"),
      }));
      await mark("proposed").run();
      proposed++;
    }
  }
  // A proposal the owner confirmed: its 警示 ends
  for (const a of await openAlerts(db, { kinds: ["stripe_deposit_adjust"], limit: 1000 })) {
    const t = a.ref ? await db.prepare(`SELECT ${txnStateSql("t")} FROM transactions t WHERE t.id = ?`).bind(a.ref).first<{ effective_category_code: string }>() : null;
    if (t?.effective_category_code === INTERNAL_TRANSFER) await resolveAlertById(db, a.id, "system");
  }
  return { reopened, proposed };
}

/** The 調整 proposed for a deposit (its 警示 is open and nothing has moved it to 8000 yet); null when there is none. */
export async function stripeDepositProposal(db: D1Database, t: Pick<Deposit, "id" | "effective_category_code">): Promise<{ code: string; reason: string } | null> {
  if (t.effective_category_code === INTERNAL_TRANSFER) return null;
  return (await alertOpen(db, "stripe_deposit_adjust", t.id)) ? { code: INTERNAL_TRANSFER, reason: say(STRIPE_DEPOSIT_REASON) } : null;
}
