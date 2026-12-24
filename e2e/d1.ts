import { execFileSync } from "node:child_process";
import type { ProposalData } from "../src/command/proposals";

/**
 * Runs SQL on the database `npm run e2e:serve` serves. Only for what the e2e server cannot make itself: it has no AI and
 * no bank, so an AI 提案 (and the files of its conversation), or a 交易 a sync brought, exists only when written here.
 */
export const d1 = (sql: string) => execFileSync("npx", ["wrangler", "d1", "execute", "ledger", "--local", "--persist-to", ".wrangler/e2e", "--command", sql], { stdio: "pipe" });

const NOW = "strftime('%Y-%m-%dT%H:%M:%SZ', 'now')";
/** SET: the bank reports the account's balance now, and the sync read every 交易 behind it (readToBalanceSql). */
const READ_NOW = `source_balance_at = ${NOW}, last_synced_at = ${NOW}, sync_position = NULL`;
const text = (s: string) => `'${s.replaceAll("'", "''")}'`;

/**
 * A conversation `id` whose one answer left these 提案, as the AI 指令 stores them: what was proposed, as JSON
 * (src/command/proposals.ts), numbered P1, P2, … in order. Its 提案 are `${id}-p1`, `${id}-p2`, …. `files`: what its
 * message attached (file 1, 2, …), stored in the e2e server's R2.
 */
export function aiProposals(id: string, proposals: ProposalData[], files: AttachedFile[] = []) {
  const rows = proposals.map((p, i) => `(${text(`${id}-p${i + 1}`)}, ${text(id)}, ${text(`${id}-t1`)}, 'P${i + 1}', ${text(p.kind)}, ${text(JSON.stringify({ ...p, label: `P${i + 1}` }))}, ${NOW})`);
  const stored = files.map((f, i) => attach(id, i + 1, f));
  d1(
    `INSERT INTO command_conversations (id, title, created_at, updated_at) VALUES (${text(id)}, 'Example invoices', ${NOW}, ${NOW});` +
      `INSERT INTO command_turns (id, conversation_id, seq, user_text, files_json, answer, model, api_json, created_at, status, alive_at) VALUES (${text(`${id}-t1`)}, ${text(id)}, 1, 'Example invoices', ${text(JSON.stringify(stored))}, 'Proposals', 'fake', '[]', ${NOW}, 'done', ${NOW});` +
      `INSERT INTO command_proposals (id, conversation_id, turn_id, label, kind, data_json, updated_at) VALUES ${rows.join(", ")};`,
  );
}

/** A conversation `id` whose one answer is `answer` (Markdown), with no 提案. */
export function aiAnswer(id: string, answer: string) {
  d1(
    `INSERT INTO command_conversations (id, title, created_at, updated_at) VALUES (${text(id)}, 'Example question', ${NOW}, ${NOW});` +
      `INSERT INTO command_turns (id, conversation_id, seq, user_text, files_json, answer, model, api_json, created_at, status, alive_at) VALUES (${text(`${id}-t1`)}, ${text(id)}, 1, 'Example question', '[]', ${text(answer)}, 'fake', '[]', ${NOW}, 'done', ${NOW});`,
  );
}

/** A file attached to the message, as the owner chose it. */
export interface AttachedFile {
  name: string;
  type: string;
  data: Uint8Array;
}

/**
 * Stores file `index` of conversation `id` in the R2 bucket the e2e server serves, under the AI 指令's folder, and
 * answers it as its turn lists it (src/command/files.ts).
 */
function attach(id: string, index: number, f: AttachedFile) {
  const key = `command-uploads/${id}/01J0000000000000000000000${index}.${f.name.split(".").pop()}`;
  execFileSync("npx", ["wrangler", "r2", "object", "put", `ledger-backups/${key}`, "--pipe", "--content-type", f.type, "--local", "--persist-to", ".wrangler/e2e"], {
    input: f.data,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return { index, name: f.name, type: f.type, size: f.data.length, key };
}

/**
 * A Stripe account as the Stripe sync makes it (src/sync/stripe.ts), with no 交易 and a balance of 0 that Stripe reports
 * too, so it raises no problem of its own on 對帳 or 關帳.
 */
export function stripeAccount(id: string, name: string) {
  d1(
    "INSERT OR IGNORE INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date, source_balance_cents, source_balance_at, last_synced_at) " +
      `VALUES (${text(`stripe_${id}`)}, ${text(name)}, 'bank', 'stripe', 'stripe', ${text(id)}, '2025-03-01', 0, ${NOW}, ${NOW});`,
  );
}

/**
 * A Stripe payment as the Stripe sync records it (src/sync/stripe-source.ts): its gross amount, `id`, filed under 4000
 * and confirmed, and its fee, `${id}-fee`, filed under 6020, on Stripe account `account` (made with stripeAccount), whose
 * balance Stripe reports as the ledger has it. raw_json holds only what ADR 0011 §9 lists; the account is in test mode.
 */
export function stripePayment(account: string, id: string, txnDate: string, grossCents: number, feeCents: number, product: string) {
  const raw = (part: string) =>
    text(JSON.stringify({
      reporting_category: "charge", type: "charge", part, amount: grossCents, fee: feeCents, net: grossCents - feeCents, currency: "usd",
      created: Date.parse(`${txnDate}T18:00:00Z`) / 1000, available_on: Date.parse(`${txnDate}T18:00:00Z`) / 1000 + 2 * 86400, source: `ch_${id}`,
      products: [{ id: `prod_${id}`, name: product }], payment_link: `plink_${id}`, amount_tax: 0, payout: null, arrival_date: null, livemode: false,
    }));
  const acct = text(`stripe_${account}`);
  d1(
    "INSERT INTO transactions (id, account_id, source, external_id, txn_date, source_date, amount_cents, payee_raw, payee_norm, description, category_code, status, review_status, classified_by, raw_json, created_at, updated_at, updated_by) VALUES " +
      `(${text(id)}, ${acct}, 'stripe', ${text(`txn_${id}`)}, ${text(txnDate)}, ${text(txnDate)}, ${Math.trunc(grossCents)}, 'Stripe', 'STRIPE', ${text(product)}, '4000', 'posted', 'confirmed', 'user', ${raw("gross")}, ${NOW}, ${NOW}, 'system'), ` +
      `(${text(`${id}-fee`)}, ${acct}, 'stripe', ${text(`txn_${id}:fee`)}, ${text(txnDate)}, ${text(txnDate)}, ${-Math.trunc(feeCents)}, 'Stripe', 'STRIPE', 'Stripe 手續費', '6020', 'posted', 'auto', 'fixed', ${raw("fee")}, ${NOW}, ${NOW}, 'system');` +
      "UPDATE money_accounts SET source_balance_cents = opening_balance_cents + " +
      `(SELECT COALESCE(SUM(amount_cents), 0) FROM transactions WHERE account_id = ${acct} AND status = 'posted'), ${READ_NOW} WHERE id = ${acct};`,
  );
}

/**
 * A 交易 a sync brought that still waits in 待分類 (so also in 待確認), on a bank account whose balance the bank
 * reports as the ledger has it, so the account raises no problem of its own. The site records nothing in 待分類 by hand:
 * a 股東代墊 is an expense or an asset. `id` names the 交易.
 */
export function syncedUncategorized(id: string, txnDate: string, payee: string, cents: number) {
  d1(
    "INSERT OR IGNORE INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date) " +
      "VALUES ('e2e-checking', 'Example Checking', 'bank', 'deposit', 'mercury', 'e2e-account', '2025-01-01');" +
      "INSERT INTO transactions (id, account_id, source, external_id, txn_date, source_date, amount_cents, payee_raw, category_code, status, review_status, created_at, updated_at, updated_by) " +
      `VALUES (${text(id)}, 'e2e-checking', 'mercury', ${text(id)}, ${text(txnDate)}, ${text(txnDate)}, ${Math.trunc(cents)}, ${text(payee)}, '9999', 'posted', 'needs_review', ${NOW}, ${NOW}, 'system');` +
      "UPDATE money_accounts SET source_balance_cents = opening_balance_cents + " +
      "(SELECT COALESCE(SUM(amount_cents), 0) FROM transactions WHERE account_id = 'e2e-checking' AND status = 'posted'), " +
      `${READ_NOW} WHERE id = 'e2e-checking';`,
  );
}

/**
 * A 交易 a sync brought (as `syncedUncategorized`) that the AI then filed under `code` with `confidence`: it waits in
 * 待確認 for the owner, as every AI 分類 does (docs/adr/0009). The e2e server has no AI to write it.
 */
export function aiSuggested(id: string, txnDate: string, payee: string, cents: number, code: string, confidence: number) {
  syncedUncategorized(id, txnDate, payee, cents);
  d1(`UPDATE transactions SET category_code = ${text(code)}, classified_by = 'ai:e2e', ai_confidence = ${Number(confidence)}, ai_reason = 'Example reason' WHERE id = ${text(id)}`);
}

/**
 * A 交易 a sync brought, filed under `code`: confirmed by the owner when `confidence` is null, otherwise the AI's
 * suggestion with that confidence, waiting in 待確認. `on` says where: a payee on the checking account of
 * `syncedUncategorized`, or Mercury's type of a Treasury 交易, whose payee is the account itself as the sync writes it.
 * The account is made the first time, and the bank reports its balance as the ledger has it, so it raises no problem
 * of its own.
 */
export function syncedFiled(id: string, txnDate: string, cents: number, code: string, confidence: number | null, on: { payee: string } | { treasury: string }) {
  const [account, name, subtype, externalId, payee, raw] =
    "treasury" in on
      ? ["e2e-treasury", "Mercury Treasury", "treasury", "e2e-treasury-account", "Mercury Treasury", { type: on.treasury }]
      : ["e2e-checking", "Example Checking", "deposit", "e2e-account", on.payee, { kind: "outgoingPayment" }];
  const ai = confidence != null;
  d1(
    "INSERT OR IGNORE INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date) " +
      `VALUES (${text(account)}, ${text(name)}, 'bank', ${text(subtype)}, 'mercury', ${text(externalId)}, '2025-01-01');` +
      "INSERT INTO transactions (id, account_id, source, external_id, txn_date, source_date, amount_cents, payee_raw, payee_norm, category_code, status, review_status, classified_by, ai_confidence, ai_reason, raw_json, created_at, updated_at, updated_by) " +
      `VALUES (${text(id)}, ${text(account)}, 'mercury', ${text(id)}, ${text(txnDate)}, ${text(txnDate)}, ${Math.trunc(cents)}, ${text(payee)}, ${text(payee.toUpperCase())}, ${text(code)}, 'posted', ` +
      `${ai ? `'needs_review', 'ai:e2e', ${Number(confidence)}, 'Example reason'` : "'confirmed', 'user', NULL, NULL"}, ${text(JSON.stringify(raw))}, ${NOW}, ${NOW}, 'system');` +
      "UPDATE money_accounts SET source_balance_cents = opening_balance_cents + " +
      `(SELECT COALESCE(SUM(amount_cents), 0) FROM transactions WHERE account_id = ${text(account)} AND status = 'posted'), ` +
      `${READ_NOW} WHERE id = ${text(account)};`,
  );
}

/**
 * A Mercury deposit from Stripe filed and confirmed as 4000 in a month that is closed, with the 調整 to 8000 the Stripe
 * sync proposes for it (src/sync/stripe-deposits.ts): its stripe_deposit_fixes row and its open stripe_deposit_adjust
 * 警示. The e2e server reads no Stripe, so the proposal is written here; the month is closed straight in period_locks.
 */
export function stripeDepositToAdjust(id: string, txnDate: string, cents: number) {
  syncedFiled(id, txnDate, cents, "4000", null, { payee: "STRIPE" });
  d1(
    `INSERT OR IGNORE INTO period_locks (period, locked_at) VALUES (${text(txnDate.slice(0, 7))}, ${NOW});` +
      `INSERT INTO stripe_deposit_fixes (txn_id, payout_txn_id, action, created_at) VALUES (${text(id)}, ${text(`${id}-payout`)}, 'proposed', ${NOW});` +
      `INSERT INTO alerts (id, kind, severity, message, ref, created_at) VALUES (${text(`${id}-alert`)}, 'stripe_deposit_adjust', 'warning', 'Example: a Stripe payout filed as income', ${text(id)}, ${NOW});`,
  );
}
