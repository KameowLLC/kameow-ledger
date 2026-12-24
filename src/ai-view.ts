// What leaves the system for an AI (hard rule 9). Every 交易, payee summary and list of 會計科目 an AI reads is shaped
// here, and amounts become US dollars here, at the edge; the callers keep cents. One function per AI use:
//   - 分類 (src/classify/): `classifierItem`, and `categoryTable` in its system prompt
//   - the AI 指令's tools (src/command/tools.ts): `commandTxn`, `commandTxnDetail`, `commandSubscription`,
//     `commandReminder`, `commandDoneReminder`, `commandCoaEntry`, `commandRule`, `commandRuleLists`,
//     `commandRecurringCheck`, and `usd` for the amounts in its other tools; `categoryTable` in its system prompt
//   - 偵測續約, the AI 指令's list_renewal_candidates (src/reminders-ai.ts): `payeeSummary`
// Never in these shapes: account or routing numbers, addresses, Mercury's ids and links, attachment file names, raw bank
// data. The only ids here are this system's own 交易, 提醒事項 and 規則 ids, so the AI can name what it read and propose
// a change to it; an account goes by its name. (A 規則's conditions may name a Mercury 對象 by its id when no 交易 on
// the ledger carries it any more: docs/usage.md, What is sent to the AI.)
// (The AI 指令's other tools, shaped in tools.ts, also give the accounts and 警示; docs/usage.md, What is sent to the AI says what those
// contain.)
// docs/usage.md, What is sent to the AI lists exactly what these return, and test/ai-view.test.ts pins the key sets: a new field fails there
// until that section changes with it (docs/adr/0001-what-the-ai-sees.md). The shapes are plain JSON-able data, not tied
// to one AI provider.
import { accountTypeLabel, type Account } from "./ledger/accounts";
import { reasonOf } from "./ledger/provenance";
import type { TxnRowData, TxnWithSurroundings } from "./ledger/query";
import type { Category } from "./categories";
import type { Deadline, OpenDeadline } from "./deadlines";
import type { Txn } from "./ledger/write";
import { named, said, say } from "./i18n";
import { fmtDateTime, fmtDollars } from "./lib/util";
import type { Charge, PayeeHistory, RecurringCheck, Subscription } from "./reports/subscriptions";
import { AI_CONDITIONS, describeConditions, onlyCondition, type RuleChoices } from "./rule-conditions";
import type { ActiveRules, Rule } from "./rules";
import { MERCURY_STATUS_LABEL, mercuryFacts, type MercuryFacts } from "./sync/mercury-facts";
import { descriptionInWords, stripeFacts } from "./sync/stripe-facts";

/**
 * An amount as every AI payload carries it: US dollars as a JSON number, the double nearest the exact decimal, so
 * `JSON.stringify` writes that decimal back ("12.34", "-0.05", "125"). It exists to be serialised: never do arithmetic
 * on it and never read cents back from it (rule 5); the domain data next to it keeps the cents.
 */
export const usd = (cents: number): number => Number(fmtDollars(cents));

/** The 會計科目 an AI chooses from, for a system prompt: code｜name｜kind｜description, one per line. */
export const categoryTable = (cats: Category[]): string => cats.map((c) => `${c.code}｜${c.name}｜${c.kind}｜${c.description}`).join("\n");

// ---- Mercury's own data about a 交易 ----

const cut = (v: string | null, max = 120) => (v ? v.slice(0, max) : null);
const joined = (xs: string[], max = 120) => cut(xs.map((x) => x.slice(0, max)).join("; ") || null, 1000);

function clues(f: MercuryFacts): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (k: string, v: string | null) => {
    if (v) out[k] = v;
  };
  put("kind", cut(f.kind));
  put("counterparty_nickname", cut(f.counterpartyNickname));
  put("mercury_category", cut(f.mercuryCategory));
  put("category", cut(f.category));
  put("gl_code", joined(f.glCodes));
  put("merchant_category", joined(f.merchantCategories));
  put("currency", joined(f.currencies, 10));
  put("related", joined([...new Set(f.related.map((r) => r.kind).filter(Boolean))], 40));
  return out;
}

/**
 * The clues in a Mercury 交易's raw data that help classify it and are not sensitive: the transaction kind, the
 * counterparty's nickname, Mercury's category and category name, the GL codes, the merchant category, foreign
 * currencies, and the kinds of related transactions. Left out on purpose: Mercury's `details` (addresses, account and
 * routing numbers), attachments, the dashboard link and every id. The 交易明細 page marks these rows as seen by the AI.
 */
export const mercuryAiDetails = (rawJson: string | null): Record<string, string> => clues(mercuryFacts(rawJson));

/**
 * get_txn's `bank`: the clues above, plus what the AI 指令 needs to explain a payment: Mercury's status, its times, why
 * it failed, the currency conversion, and whether Mercury flags a missing receipt. Not here: what the 交易 already
 * carries (the bank's payee name; its description, memo and note; the Treasury security) and what identifies or links
 * outside (the check number, attachment file names, the Mercury link).
 */
function commandBank(f: MercuryFacts): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = clues(f);
  const put = (k: string, v: string | null) => {
    if (v) out[k] = v;
  };
  if (!f.isTreasury) put("mercury_status", cut(named(MERCURY_STATUS_LABEL, f.status)));
  put("created_at", fmtDateTime(f.createdAt));
  put("posted_at", fmtDateTime(f.postedAt));
  if (f.status === "pending") put("estimated_delivery", fmtDateTime(f.estimatedDeliveryDate));
  put("failed_at", fmtDateTime(f.failedAt));
  put("failure_reason", cut(f.reasonForFailure, 300));
  put("exchange", cut(f.exchange.map(([k, v]) => `${k}: ${v}`).join("; ") || null, 300));
  if (f.missingReceipt) out.missing_receipt = true;
  return out;
}

// ---- Stripe's own data about a 交易 ----

/**
 * What the AI sees of a Stripe 交易 beyond its date, amount and account name (ADR 0011 §10): its type (Stripe's
 * reporting category) and its products' names. Never Stripe's ids, links, the payout or anything about the customer
 * (none of which is stored anyway). The 交易明細 page marks these rows as seen by the AI.
 */
export function stripeAiDetails(rawJson: string | null): Record<string, string> {
  const f = stripeFacts(rawJson);
  const out: Record<string, string> = {};
  const type = f.part === "fee" ? "fee" : f.reportingCategory;
  if (type) out.stripe_type = type.slice(0, 40);
  const products = joined(f.products.map((p) => p.name));
  if (products) out.products = products;
  return out;
}

/** The clues of a 交易 from its source: Mercury's or Stripe's; none for a manual one. */
const sourceAiDetails = (t: { source: string; raw_json: string | null }): Record<string, string> =>
  t.source === "mercury" ? mercuryAiDetails(t.raw_json) : t.source === "stripe" ? stripeAiDetails(t.raw_json) : {};

// ---- 分類 ----

/** A 交易 waiting for 分類, with the account columns the classifier's query adds. */
export type ClassifierTxn = Pick<Txn, "id" | "txn_date" | "amount_cents" | "payee_norm" | "description" | "source" | "raw_json"> & {
  account_name: string;
  account_kind: Account["kind"];
  account_subtype: string;
};

/** The hint for 請 AI 重新分類 is cut to this many characters; its forms type the same. */
export const HINT_MAX = 300;

/** Who wrote a hint: the owner, or the AI 指令 in a 提案 the owner confirmed as it was. */
export type HintBy = "user" | "ai";

/** One 交易 as the classifier sends it. */
export interface ClassifierItem {
  /** This system's 交易 id, so each result maps back */
  id: string;
  date: string;
  /** Always positive; `direction` says which way the money went */
  amount_usd: number;
  direction: "in" | "out";
  account: string;
  /** The account's type in words, e.g. 公司銀行存款帳戶, 公司信用卡, 股東代墊 */
  account_type: string;
  payee: string;
  description: string;
  /** The 會計科目 codes the owner confirmed for the same payee, most used first */
  confirmed_history: string[];
  /** Mercury's clues (`mercuryAiDetails`) or Stripe's (`stripeAiDetails`); left out when there are none */
  details?: Record<string, string>;
  /** The owner's hint when asking the AI to classify again; left out when there is none */
  user_hint?: string;
  /**
   * The hint the AI 指令 wrote, in its place: never sent as the owner's words, which count for more, since the AI can
   * have it from text an outsider wrote (an invoice, a payee)
   */
  ai_hint?: string;
}

export function classifierItem(t: ClassifierTxn, confirmedHistory: string[], hint = "", hintBy: HintBy = "user"): ClassifierItem {
  const details = sourceAiDetails(t);
  const h = hint.trim().slice(0, HINT_MAX);
  return {
    id: t.id,
    date: t.txn_date,
    amount_usd: usd(Math.abs(t.amount_cents)),
    direction: t.amount_cents >= 0 ? "in" : "out",
    account: said(t.account_name),
    account_type: accountTypeLabel({ kind: t.account_kind, subtype: t.account_subtype }),
    payee: t.payee_norm ?? "",
    description: descriptionInWords(t) ?? "",
    confirmed_history: confirmedHistory,
    ...(Object.keys(details).length ? { details } : {}),
    ...(!h ? {} : hintBy === "ai" ? { ai_hint: h } : { user_hint: h }),
  };
}

// ---- The AI 指令 ----

/**
 * A 交易's 分類 as the AI 指令 reads it: its effective 分類, so the AI does not propose a correction a 調整 already
 * made; for one a 調整 moved, also its own 分類, the one a search by 分類 finds it under.
 */
function commandCategory(t: TxnRowData, cats: Map<string, Category>): string {
  const now = `${t.effective_category_code} ${cats.get(t.effective_category_code)?.name ?? ""}`.trim();
  return t.effective_category_code === t.category_code ? now : say("{category}（已調整；原分類 {code}）", { category: now, code: t.category_code });
}

/** A 交易 as the AI 指令's search lists it. Amounts are signed: money out is negative. */
export function commandTxn(t: TxnRowData, cats: Map<string, Category>) {
  return {
    id: t.id,
    date: t.txn_date,
    account: t.account_name,
    payee: t.payee_raw,
    description: t.description,
    amount_usd: usd(t.amount_cents),
    category: commandCategory(t, cats),
    review: t.review_status,
    status: t.status,
    receipts: t.receipts,
    note: t.note,
  };
}

/** How many audit entries get_txn sends, newest first. */
export const DETAIL_HISTORY = 10;

/**
 * A 交易 as get_txn gives it: the search row, then what can be done with it, the bank's data, related 交易 (the
 * transfer's other side, the 交易 an adjustment corrects, its adjustments, and what Mercury says is related), receipts
 * and history. `d` is the 交易 with what surrounds it (src/ledger/query.ts); this decides what of it the AI sees.
 */
export function commandTxnDetail(d: TxnWithSurroundings, cats: Map<string, Category>) {
  const { t } = d;
  return {
    ...commandTxn(t, cats),
    source: t.source,
    account_type: d.accountType,
    ai_reason: reasonOf(t),
    ai_confidence: t.ai_confidence,
    locked: !!t.locked,
    can: d.can,
    bank: t.source === "mercury" ? commandBank(mercuryFacts(t.raw_json)) : t.source === "stripe" ? stripeAiDetails(t.raw_json) : {},
    related: [...d.related, ...d.relatedMercury].map((r) => ({ id: r.id, date: r.txn_date, amount_usd: usd(r.amount_cents), payee: r.payee_raw })),
    receipts: d.receipts.map((r) => ({ filename: r.filename, type: r.content_type, uploaded_at: r.uploaded_at })),
    history: d.history.slice(0, DETAIL_HISTORY).map((h) => ({ at: h.at, actor: h.actor, action: h.action })),
  };
}

/** A 訂閱 as list_reminders gives it: what is paid each month, a positive amount. */
export const commandSubscription = (s: Subscription) => ({ payee: s.name, monthly_usd: usd(s.last_cents), last_date: s.last_date, category: s.category_code });

/** A 提醒事項 not done yet, as list_reminders gives it; its id is how a 提案 names it (propose_reminder_change). */
export const commandReminder = (d: OpenDeadline) => ({
  id: d.id, title: d.title, due: d.due_date, days_left: d.due.days, category: d.category, repeat_months: d.repeat_months, note: d.note,
});

/** A 提醒事項 done lately, as list_reminders gives it. */
export const commandDoneReminder = (d: Deadline) => ({ id: d.id, title: d.title, due: d.due_date, done_at: d.done_at });

/** A 會計科目 named for the AI: its code and name, e.g. "6200 軟體與雲端服務". */
const categoryName = (code: string, cats: Map<string, Category>) => `${code} ${cats.get(code)?.name ?? ""}`.trim();

/**
 * A 規則 as list_rules gives it: its conditions in the 規則 page's words (`describeConditions`, a Mercury 對象 or card by
 * the name the page shows), and its id, which is how a 提案 names it (propose_rule_edit, propose_rule_switch).
 */
export const commandRule = (r: Rule, choices: RuleChoices, cats: Map<string, Category>) => ({
  id: r.id,
  conditions: describeConditions(r, choices),
  category: categoryName(r.category_code, cats),
  priority: r.priority,
  auto_confirm: !!r.auto_confirm,
  active: !!r.active,
  hits: r.hit_count,
  // A GL code 對照 (src/rules.ts isGlMapping): changed through propose_gl_mapping, as on the 規則 page's table
  gl_mapping: onlyCondition(r) === "gl_code",
});

/**
 * What list_rules gives beside the 規則: for each condition whose values the AI is told (`ai.list` in
 * src/rule-conditions.ts), the ones on the ledger, by name and never by ID, and how many 交易 each is on; a GL code also
 * with the 會計科目 it maps to, as the 規則 page's GL code 對照 table shows it.
 */
export const commandRuleLists = (choices: RuleChoices, active: ActiveRules, cats: Map<string, Category>) => {
  const mapped = (gl: string) => {
    const rule = active.glMapping(gl);
    return { mapped_to: rule ? categoryName(rule.category_code, cats) : null };
  };
  return Object.fromEntries(
    AI_CONDITIONS.lists.map(({ condition, name, item }) => [
      name, choices[condition].map((c) => ({ [item]: c.name, txns: c.n ?? 0, ...(condition === "gl_code" ? mapped(c.value) : {}) })),
    ]),
  );
};

/**
 * A 會計科目 as list_categories gives it: the fields its edit form has, the inactive ones included, so a 修改會計科目
 * 提案 starts from what is there. (The system prompt's `categoryTable` has only the active ones.)
 */
export const commandCoaEntry = (c: Category) => ({
  code: c.code, name: c.name, kind: c.kind, description: c.description, irs_ref: c.irs_ref,
  always_review: !!c.always_review, active: !!c.active, sort_order: c.sort_order,
});

/** A charge as 週期性扣款檢查 names it: its 交易 id (for get_txn), date, amount and account name. */
const recurringCharge = (c: Charge) => ({ txn_id: c.id, date: c.date, amount_usd: usd(c.cents), account: c.account });

/**
 * What 週期性扣款檢查 found, as check_recurring_charges gives it: the program's findings (src/reports/subscriptions.ts),
 * the payee as the bank wrote it, amounts in dollars. A change's difference is worked out in cents first.
 */
export const commandRecurringCheck = (r: RecurringCheck) => ({
  checked: r.checked,
  amount_changes: r.amount_changes.map((x) => ({
    payee: x.name, account: x.account, category: x.category_code, from_usd: usd(x.from_cents), to_usd: usd(x.to_cents),
    change_usd: usd(x.to_cents - x.from_cents), since: recurringCharge(x.since), charges_since: x.charges_since,
  })),
  new: r.new.map((x) => ({ payee: x.name, account: x.account, category: x.category_code, first: recurringCharge(x.first), charges: x.count, amount_usd: usd(x.last_cents) })),
  stopped: r.stopped.map((x) => ({ payee: x.name, account: x.account, category: x.category_code, last: recurringCharge(x.last), expected: x.expected, days_late: x.days_late })),
  duplicates: r.duplicates.map((x) => ({ payee: x.name, category: x.category_code, same_account: x.same_account, charges: x.charges.map(recurringCharge) })),
});

// ---- 偵測續約 ----

/** How many of a payee's latest charge dates 偵測續約 sends. */
const PAYEE_DATES = 12;

/** A payee as 偵測續約 sends it: its expenses of the last 13 months, summarised. */
export interface PayeeSummary {
  /** The normalised payee name, the key the AI answers with */
  payee: string;
  /** The payee as the bank wrote it */
  name: string;
  /** The 會計科目 of the latest charge */
  category_code: string;
  count: number;
  last_date: string;
  last_amount_usd: number;
  min_amount_usd: number;
  max_amount_usd: number;
  /** Median days between two charges; null when there is one */
  median_gap_days: number | null;
  dates: string[];
}

export function payeeSummary(h: PayeeHistory): PayeeSummary {
  const cents = h.charges.map((x) => x.cents);
  const last = h.charges[h.charges.length - 1];
  return {
    payee: h.payee,
    name: h.name,
    category_code: h.category_code,
    count: h.charges.length,
    last_date: last.date,
    last_amount_usd: usd(last.cents),
    min_amount_usd: usd(Math.min(...cents)),
    max_amount_usd: usd(Math.max(...cents)),
    median_gap_days: h.median_gap_days,
    dates: h.charges.map((x) => x.date).slice(-PAYEE_DATES),
  };
}
