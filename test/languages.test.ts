// Nothing on a page, in a mail or in a CSV file is in Chinese while the owner reads English. The types see to it that
// every text is in every language (src/i18n.ts), test/translations.test.mjs that it says the same there, and
// test/texts.test.mjs that none stands in the code by itself; this reads the pages, for a text that is shown as it is
// kept, or was said in the wrong language. English shows it best: everything the ledger here holds is in Latin letters,
// so a Chinese character in an answer is always the program's. The other languages go through the same code. The last
// test is the other way round: words that are not the program's are never translated.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ALERT_KINDS } from "../src/alerts";
import { app } from "../src/app";
import { categoryEditProblem, editOf, getCategories } from "../src/categories";
import { LANGS, inLang, msg, say, stored, type Lang, type Text } from "../src/i18n";
import { startTurn, systemPrompt } from "../src/command/run";
import { commandTools } from "../src/command/tools";
import { getTxn, returnToReview, updateTxnByUser, upsertSourceTxn } from "../src/ledger/write";
import { JOBS, type Job } from "../src/job-runs";
import { runDaily, runSync } from "../src/jobs";
import { addDays, bizDate, nowIso, periodOf, shiftPeriod, ulid } from "../src/lib/util";
import { addReceipts } from "../src/receipts";
import { buildReminderMail } from "../src/reminder-email";
import { syncSummary } from "../src/status";
import { memoryMercury, type MercuryRecords, type MercuryTxn } from "../src/sync/mercury-source";
import { memoryStripes, type StripeBalanceTxnRecord } from "../src/sync/stripe-source";
import { aiKeys, backups, brokenMail, envWith, mailer, mercuryWebhook, oneStripe, STRIPE } from "./env";
import { bankReports, categorise, count, db, fakeAi, fakeWorkflow, freshDb, get, jobRun, lock, one, post, scripted, sendMessage, setSetting, src, syncRequest, urlOf } from "./helpers";

const CHINESE = /[\p{Script=Han}（）「」、，。；：？！｜・]/u;
/**
 * The pieces of an answer that have Chinese in them, but for the name of the language itself in the switch, and what a
 * form decides on (`shown`), which is sent back as the database has it and is not to read
 */
const chineseIn = (answer: string) =>
  [...new Set(Object.values(LANGS).reduce((rest, name) => rest.replaceAll(name, ""), answer.replace(/<input type="hidden" name="shown"[^>]*>/g, "")).split(/[<>"\n]/).filter((x) => CHINESE.test(x)))];

const EVERY = Object.keys(LANGS) as Lang[];
const TRANSLATED = EVERY.filter((l) => l !== "zh-Hant");

const TODAY = bizDate();
/** Day d of the month n months ago */
const day = (n: number, d: number) => `${shiftPeriod(periodOf(TODAY), -n)}-${String(d).padStart(2, "0")}`;
const unix = (date: string) => Date.parse(`${date}T18:00:00Z`) / 1000;

// ---- What Mercury, Stripe and the AI answer ----

let seq = 0;
const bank = (date: string, amount: number, counterpartyName: string, over: Partial<MercuryTxn> = {}): MercuryTxn => ({
  id: `m${++seq}`, accountId: "A1", amount, status: "sent", kind: amount < 0 ? "debitCardTransaction" : "externalTransfer",
  createdAt: `${date}T17:00:00Z`, postedAt: `${date}T18:00:00Z`, counterpartyName, bankDescription: `${counterpartyName} ${seq}`, ...over,
});
const MONTHS = Array.from({ length: 13 }, (_, i) => 13 - i);
const TXNS = [
  ...MONTHS.flatMap((n) => [
    bank(day(n, 3), 3000, "EXAMPLE CLIENT"),
    bank(day(n, 5), n === 1 ? -30 : -24, "EXAMPLE HOST", { cardId: "11111111-2222-3333-4444-555555554321", generalLedgerCodeName: "6200 - Software" } as Partial<MercuryTxn>),
    bank(day(n, 7), -55.5, "EXAMPLE SHOP"),
  ]),
  bank(day(12, 9), -125, "EXAMPLE AGENT"),
  bank(day(2, 10), 5000, "EXAMPLE OWNER"),
  bank(day(2, 11), -700, "EXAMPLE OWNER"),
  bank(day(2, 12), -400, "SAVINGS", { kind: "internalTransfer" }),
  bank(day(2, 12), 400, "CHECKING", { kind: "internalTransfer", accountId: "A2" }),
  bank(day(2, 13), -90, "SAVINGS", { kind: "internalTransfer" }),
  bank(day(1, 14), 19.12, "STRIPE"),
  bank(day(0, 1), -12, "EXAMPLE PENDING", { status: "pending", postedAt: null }),
  bank(day(1, 16), -15, "EXAMPLE FAILED", { status: "failed", postedAt: null }),
];
const balanceOf = (account: string) => TXNS.filter((t) => t.accountId === account && t.status === "sent").reduce((s, t) => s + t.amount, 0);
const account = (id: string, name: string) => ({ id, name, status: "active", type: "mercury", kind: "checking", createdAt: `${day(14, 1)}T12:00:00Z`, currentBalance: balanceOf(id), availableBalance: balanceOf(id) });
const MERCURY: MercuryRecords = {
  accounts: [account("A1", "Example Checking"), account("A2", "Example Savings")],
  credit: [{ id: "C1", status: "active", createdAt: `${day(14, 1)}T12:00:00Z`, currentBalance: -10, availableBalance: 990 }],
  treasury: [{ id: "TR1", status: "active", createdAt: `${day(14, 1)}T12:00:00Z`, currentBalance: 1010, availableBalance: 1010 }],
  txns: TXNS,
  treasuryTxns: [
    { id: "tr3", type: "valuationChangePosted", accountId: "TR1", description: "Value change", amount: 5, balance: 1010, canonicalDay: day(1, 20) },
    { id: "tr2", type: "dividendPosted", accountId: "TR1", description: "Dividend", amount: 9, balance: 1008, canonicalDay: day(1, 18) },
    { id: "tr1", type: "depositComplete", accountId: "TR1", description: "Deposit", amount: 1000, balance: 1000, canonicalDay: day(2, 15) },
  ],
};

const stripeTxn = (id: string, date: string, over: Partial<StripeBalanceTxnRecord>): StripeBalanceTxnRecord => ({
  id, object: "balance_transaction", amount: 0, fee: 0, net: 0, currency: "usd", created: unix(date), available_on: unix(date), reporting_category: "charge", type: "charge", source: null, status: "available", description: "Payment", ...over,
});
const STRIPES = memoryStripes({
  [STRIPE.key]: {
    account: { id: "acct_test1", created: unix(day(14, 1)) },
    balance: { available: [{ amount: -2960, currency: "usd" }, { amount: 700, currency: "eur" }], pending: [{ amount: 0, currency: "usd" }] },
    balanceTransactions: [
      stripeTxn("txn_po", day(1, 13), { reporting_category: "payout", type: "payout", amount: -1912, net: -1912, source: "po_1" }),
      stripeTxn("txn_dp", day(1, 12), { reporting_category: "dispute", type: "adjustment", amount: -2000, fee: 1500, net: -3500, source: "dp_1" }),
      stripeTxn("txn_re", day(1, 11), { reporting_category: "refund", type: "refund", amount: -500, net: -500, source: "re_1" }),
      stripeTxn("txn_tax", day(1, 10), { amount: 1100, fee: 60, net: 1040, source: "ch_2" }),
      stripeTxn("txn_pay", day(1, 9), { amount: 2000, fee: 88, net: 1912, source: "ch_1" }),
    ],
    charges: [{ id: "ch_1", payment_intent: "pi_1", invoice: null }, { id: "ch_2", payment_intent: "pi_2", invoice: null }],
    checkoutSessions: [1, 2].map((n) => ({
      id: `cs_${n}`, payment_intent: `pi_${n}`, payment_link: "plink_1", total_details: { amount_tax: n === 2 ? 100 : 0 },
      line_items: { data: [{ description: "Example product", price: { product: { id: "prod_1", name: "Example product" } } }] },
    })),
    payouts: [{ id: "po_1", amount: 1912, arrival_date: unix(day(1, 14)) }],
  },
});

const CODES: Record<string, string> = { "EXAMPLE CLIENT": "4000", "EXAMPLE SHOP": "6060", "EXAMPLE OWNER": "3100", STRIPE: "4000" };
const AI = fakeAi({
  classifier: async (items) => ({
    model: "example-model",
    results: items.map((i) => ({ id: i.id, category_code: CODES[(i as { payee?: string }).payee ?? ""] ?? "6990", confidence: (i as { payee?: string }).payee === "EXAMPLE SHOP" ? 0.4 : 0.95, reason: "Example reason" })),
  }),
});

const PDF = new File([new TextEncoder().encode("%PDF-1.7\n1 0 obj\n")], "invoice.pdf");
const txnId = async (payee: string, date?: string) =>
  (await one<{ id: string }>(`SELECT id FROM transactions WHERE payee_raw = ? AND status = 'posted' ${date ? "AND source_date = ?" : ""} ORDER BY txn_date LIMIT 1`, payee, ...(date ? [date] : [])))!.id;

/** A 提案 of every kind the AI 指令 makes, as its tools take them */
async function everyProposal(): Promise<[string, unknown][]> {
  const shop = await txnId("EXAMPLE SHOP", day(1, 7));
  const deadlines = (await db().prepare("SELECT id, title, done_at FROM deadlines ORDER BY due_date").all<{ id: string; title: string; done_at: string | null }>()).results;
  const named = (title: string) => deadlines.find((d) => d.title === title)!.id;
  const rules = (await db().prepare("SELECT id, active FROM rules").all<{ id: string; active: number }>()).results;
  const [on, off] = [rules.find((r) => r.active)!.id, rules.find((r) => !r.active)!.id];
  return [
    ["propose_owner_paid_expense", { txn_date: day(1, 21), amount_cents: 9600, payee: "Example Store", category_code: "6200", description: "Example plan", file: 1 }],
    ["propose_category_change", { txn_id: shop, category_code: "6200", reason: "Example reason" }],
    ["propose_category_change", { txn_id: await txnId("EXAMPLE CLIENT", day(5, 3)), category_code: "4950", reason: "Example reason" }],
    ["propose_reminder", { title: "Example renewal", due_date: day(-2, 5), repeat_months: 12, category: "renewal", note: "Example note" }],
    ["propose_renewal", { payee: "EXAMPLE AGENT", title: "Example agent", category: "renewal", repeat_months: 12, reason: "Example reason" }],
    ["propose_reminder_change", { id: named("Example yearly"), action: "complete" }],
    ["propose_reminder_change", { id: named("Example done"), action: "reopen" }],
    ["propose_reminder_change", { id: deadlines.find((d) => d.title.includes("5472") && !d.done_at)!.id, action: "extend" }],
    ["propose_reminder_change", { id: named("Example monthly"), action: "category", category: "tax" }],
    ["propose_coa_add", { code: "6230", type: "expense", name: "Example courses", description: "Courses", irs_ref: "Line 27a", always_review: true }],
    ["propose_coa_edit", { code: "6060", name: "Example office", description: "Office", irs_ref: "Line 18", always_review: true, sort_order: 7 }],
    ["propose_coa_edit", { code: "6110", active: false }],
    ["propose_rule", { payee_type: "equals", payee_value: "Example Shop", direction: "out", amount_max_cents: 9000, category_code: "6060", auto_confirm: false }],
    ["propose_rule_edit", { id: on, priority: 7, category_code: "6210", auto_confirm: true }],
    ["propose_rule_switch", { id: on, active: false }],
    ["propose_rule_switch", { id: off, active: true }],
    ["propose_gl_mapping", { gl_code: "6200 - Software", category_code: "6200" }],
    ["propose_txn_change", { txn_id: shop, action: "confirm" }],
    ["propose_txn_change", { txn_id: shop, action: "edit", note: "Example note" }],
    ["propose_txn_change", { txn_id: shop, action: "reclassify", hint: "Example hint" }],
    ["propose_receipt", { txn_id: shop, file: 1 }],
  ];
}

// ---- The ledger ----

const { sent, E } = mailer(oneStripe, mercuryWebhook, aiKeys);
/** What the owner reads while the ledger is written */
let reads: Lang = "en";
const asOwner = <T>(fn: () => Promise<T>) => inLang(reads, fn);
const ok = async (path: string, form: Record<string, string> = {}, o: Parameters<typeof post>[2] = {}) => {
  const r = await post(path, form, { env: E, ...o });
  if (r.status >= 400) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r;
};
const DAILY = { mercury: memoryMercury(MERCURY), stripe: STRIPES, ai: AI };

async function emptyLedger(l: Lang = "en") {
  await freshDb();
  reads = l;
  await setSetting(db(), "language", l);
}

/** A year of business: what the sources brought, what the owner did on every page, and what the AI proposed */
async function busyLedger(l?: Lang) {
  await emptyLedger(l);
  await ok("/settings", {
    company_name: "Example LLC", formation_date: day(14, 1), owner_names: "EXAMPLE OWNER", large_amount: "2500", confidence_threshold: "0.85", ai_trust_min_confirmed: "2",
    reminder_days: "30", email_mode: "daily", reminder_email: "1", archive_email: "1", backup_email: "1",
  });
  await ok("/rules", { payee_type: "equals", payee_value: "EXAMPLE HOST", category_code: "6200", priority: "100", auto_confirm: "1" });
  await ok("/rules", { payee_type: "contains", payee_value: "EXAMPLE OLD", desc_type: "contains", desc_value: "OLD", direction: "out", amount_min: "1", amount_max: "50", category_code: "6990", priority: "50" });
  const old = (await one<{ id: string }>("SELECT id FROM rules WHERE payee_value = 'EXAMPLE OLD'"))!.id;
  await ok(`/rules/${old}/active`, { active: "0" });
  for (const [title, due, repeat] of [["Example monthly", 3, 1], ["Example quarterly", 25, 3], ["Example yearly", 20, 12], ["Example overdue", -2, 0], ["Example urgent", 5, 0], ["Example later", 200, 0], ["Example done", 1, 0]] as const) {
    await ok("/deadlines", { title, due_date: addDays(TODAY, due), repeat_months: String(repeat), category: repeat ? "renewal" : "other", note: "Example note" });
  }
  await ok(`/deadlines/${(await one<{ id: string }>("SELECT id FROM deadlines WHERE title = 'Example done'"))!.id}/done`);
  while ((await asOwner(() => runSync(E, DAILY))).more); // A round reads only so much
  await runDaily(E, DAILY);

  await ok("/rules/gl", { gl_code: "6200 - Software", category_code: "6210" });
  await ok("/transactions", { account_id: "owner_paid", txn_date: day(1, 22), amount: "12.50", direction: "out", payee: "Example Cafe", category_code: "6110", description: "Lunch", note: "Example note" });
  await ok("/transactions", { account_id: "owner_paid", txn_date: day(1, 23), amount: "8", direction: "out", payee: "Example Mistake", category_code: "6110" });
  await ok(`/transactions/${await txnId("Example Mistake")}/void`);
  const shop = await txnId("EXAMPLE SHOP", day(2, 7));
  await ok(`/transactions/${shop}/edit`, { category_code: "6060", note: "Example note" });
  await addReceipts(db(), env.BUCKET, shop, [PDF]);
  for (let n = 13; n > 3; n--) await lock(shiftPeriod(periodOf(TODAY), -n));
  const adjusted = await txnId("EXAMPLE SHOP", day(5, 7));
  await ok(`/transactions/${adjusted}/note`, { note: "Example note" });
  await ok(`/transactions/${adjusted}/adjust`, { category_code: "6210", reason: "Example reason" });
  await ok(`/transactions/${await txnId("EXAMPLE SHOP", day(1, 7))}/reclassify`, { hint: "Example hint" }, { ai: AI });
  return { shop, adjusted };
}

/** Two messages with every 提案 between them, each in one conversation */
async function everyConversation(): Promise<string[]> {
  const steps = await everyProposal();
  const talk = async () => {
    const { agent } = scripted({ steps: steps.slice(0, 11), answer: "**Done**" }, { steps: steps.slice(11), answer: "Done" });
    const first = await asOwner(() => sendMessage(db(), env.BUCKET, agent, { text: "Example question", files: [PDF] }, TODAY));
    const next = await asOwner(() => sendMessage(db(), env.BUCKET, agent, { conversationId: first.conversationId, text: "And then", files: [] }, TODAY));
    expect(first.turn.proposals.length + next.turn.proposals.length).toBe(steps.length);
    return first.conversationId;
  };
  const [open, confirmed, dismissed] = [await talk(), await talk(), await talk()];
  await db().prepare("UPDATE command_proposals SET status = 'confirmed', result_id = 'x' WHERE conversation_id = ?").bind(confirmed).run();
  await db().prepare("UPDATE command_proposals SET status = 'dismissed' WHERE conversation_id = ?").bind(dismissed).run();
  return [open, confirmed, dismissed];
}

/** A 立刻同步 and an answer of the AI 指令 at each point they can be at */
async function everyPoint() {
  const long = "2026-01-01T00:00:00Z";
  for (const [id, started, status, set] of [
    ["q1", nowIso(), "running", "round = 1"],
    ["q2", nowIso(), "running", "round = 2, accounts = 3, pending_accounts = 1, inserted = 4, updated = 1, classified = 2, ai_remaining = 5, paired = 1"],
    ["q3", nowIso(), "done", "round = 2, finished_at = started_at, accounts = 3, inserted = 4, updated = 1, classified = 2, paired = 1"],
    ["q4", nowIso(), "done", "round = 20, finished_at = started_at, accounts = 3, pending_accounts = 1, ai_remaining = 5"],
    ["q5", nowIso(), "failed", "round = 1, finished_at = started_at, sync_error = 'HTTP 500', ai_error = 'HTTP 500', error = 'HTTP 500'"],
    ["q6", long, "running", "round = 1"],
  ] as const) {
    await syncRequest(id, started, status);
    await db().prepare(`UPDATE sync_requests SET ${set} WHERE id = ?`).bind(id).run();
  }
  const ask = (agentOf: Parameters<typeof sendMessage>[2], text: string) => asOwner(() => sendMessage(db(), env.BUCKET, agentOf, { text, files: [] }, TODAY));
  await ask(async () => { throw new Error("HTTP 500"); }, "Example failure");
  await ask(async () => ({ model: "example-model", answer: "", messages: [] }), "Example silence");
  for (const text of ["Example thinking", "Example steps", "Example lost"]) await asOwner(() => startTurn(db(), env.BUCKET, fakeWorkflow().binding, { text, files: [] }, TODAY));
  await db().prepare("UPDATE command_turns SET progress = 'Example step' WHERE user_text = 'Example steps'").run();
  await db().prepare("UPDATE command_turns SET alive_at = ?, created_at = ? WHERE user_text = 'Example lost'").bind(long, long).run();
}

/** Every kind of thing 紀錄 and 總覽 list, whether or not something above made one */
async function everyKind(txn: string) {
  const deadline = (await one<{ id: string }>("SELECT id FROM deadlines LIMIT 1"))!.id;
  const REF = { transaction: txn, account: "chk", job: "mercury_sync", deadline, period: shiftPeriod(periodOf(TODAY), -2), source_txn: "x1", system: null };
  for (const [kind, k] of Object.entries(ALERT_KINDS)) {
    await db().prepare("INSERT INTO alerts (id, kind, severity, message, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(ulid(), kind, k.severity === "per_subject" ? "warning" : k.severity, stored(msg("還沒有成功的備份")), REF[k.about], nowIso()).run();
  }
  for (const job of Object.keys(JOBS) as Job[]) {
    await jobRun({ id: ulid(), job, status: "failed", started: nowIso(), finished: nowIso(), error: stored(msg("伺服器發生錯誤")), stats: { accounts: 1, inserted: 2, more: true, sent: false } });
    await jobRun({ id: ulid(), job, status: "running", started: `${day(1, 1)}T00:00:00Z` });
  }
  for (const [i, outcome] of ["ingested", "unchanged", "blocked", "ignored", "not_found", "unknown_account", "other_account", "bad_date"].entries()) {
    await db().prepare("INSERT INTO webhook_events (id, event_type, resource_id, outcome, received_at, source) VALUES (?, 'example.event', ?, ?, ?, ?)").bind(`e${i}`, `r${i}`, outcome, nowIso(), i % 2 ? "stripe" : "mercury").run();
  }
}

// ---- What is read ----

/** Every address the site answers a GET at, by its route: a new page fails the first test until it is here */
const addresses = async (): Promise<Record<string, string[]>> => {
  const ids = async (sql: string) => (await db().prepare(sql).all<{ id: string }>()).results.map((r) => r.id);
  const [txns, talks, turns, syncs, files] = await Promise.all([
    ids("SELECT id FROM transactions"), ids("SELECT id FROM command_conversations"), ids("SELECT id FROM command_turns"), ids("SELECT id FROM sync_requests"), ids("SELECT id FROM receipts"),
  ]);
  const month = shiftPeriod(periodOf(TODAY), -1);
  return {
    "/": ["/"],
    "/sync/:id": ["/sync/none", ...syncs.map((x) => `/sync/${x}`)],
    "/command": ["/command", "/command?preset=owner-paid"],
    "/command/:id": ["/command/none", ...talks.map((x) => `/command/${x}`)],
    "/command/turns/:id": ["/command/turns/none", ...turns.map((x) => `/command/turns/${x}`)],
    "/command/files/:conv/:name": ["/command/files/none/none"],
    "/transactions": ["/transactions", "/transactions?new=1", "/transactions?review=needs_review", "/transactions?receipt=missing&direction=out", "/transactions?q=nothing-has-this", `/transactions?month=${month}&status=all&account=chk&category=6200`],
    "/transactions/new": ["/transactions/new"],
    "/transactions/export.csv": ["/transactions/export.csv", "/transactions/export.csv?status=all"],
    "/transactions/:id": ["/transactions/none", ...txns.map((x) => `/transactions/${x}`)],
    "/receipts/:id": ["/receipts/none", ...files.map((x) => `/receipts/${x}`)],
    "/review": ["/review", "/review?sort=low"],
    "/reports": ["/reports", `/reports?month=${month}`, `/reports?year=${day(1, 1).slice(0, 4)}`, `/reports?from=${day(13, 1)}&to=${TODAY}`, "/reports?from=2000-01-01&to=2000-01-31"],
    "/reports/export.csv": [`/reports/export.csv?from=${day(13, 1)}&to=${TODAY}`],
    "/reports/5472.csv": [`/reports/5472.csv?from=${day(13, 1)}&to=${TODAY}`],
    "/reconciliation": ["/reconciliation"],
    "/periods": ["/periods"],
    "/periods/:period/check": [0, 1, 2, 5].map((n) => `/periods/${shiftPeriod(periodOf(TODAY), -n)}/check`).concat("/periods/none/check"),
    "/deadlines": ["/deadlines", ...["renewal", "tax", "other", "subscription"].map((k) => `/deadlines?category=${k}`)],
    "/categories": ["/categories", "/categories?kind=expense&inactive=1"],
    "/categories/:code": ["/categories/none", "/categories/6060", "/categories/9999", "/categories/3000"],
    "/rules": ["/rules", "/rules?new=1"],
    "/accounts": ["/accounts"],
    "/settings": ["/settings"],
    "/activity": ["all", "jobs", "webhook", "ops"].flatMap((t) => [1, 2, 3].map((p) => `/activity?tab=${t}&page=${p}`)),
  };
};
/** What is in Chinese on each page there is now: nothing the program says */
async function chineseOnPages(environment = E): Promise<Record<string, string[]>> {
  const found: Record<string, string[]> = {};
  for (const path of Object.values(await addresses()).flat()) {
    const chinese = chineseIn(await (await get(path, { env: environment })).text());
    if (chinese.length) found[path] = chinese;
  }
  return found;
}

describe("while the owner reads English, nothing the program says is in Chinese", () => {
  it("every address of the site is read here", async () => {
    await emptyLedger();
    expect(Object.keys(await addresses()).sort()).toEqual([...new Set(app.routes.filter((r) => r.method === "GET").map((r) => r.path))].sort());
  });

  it("on the pages of a ledger with nothing in it", async () => {
    await emptyLedger();
    expect(await chineseOnPages()).toEqual({});
    expect(await chineseOnPages(envWith({ ENV_NAME: "staging" }))).toEqual({});
  });

  it("on the pages of a busy one", async () => {
    const { shop } = await busyLedger();
    await everyConversation();
    await everyPoint();
    expect(await chineseOnPages()).toEqual({});
    await everyKind(shop);
    expect(await chineseOnPages()).toEqual({});
  });

  it("on the pages once the sources, the AI, the backup and the mail have all failed, and the months are closed", async () => {
    await busyLedger();
    await everyConversation();
    const down = async () => { throw new Error("HTTP 500"); };
    await runDaily(envWith(E, backups, brokenMail), {
      mercury: { accounts: down, page: down, txn: down }, stripe: () => ({ ...STRIPES({ name: STRIPE.name, key: STRIPE.key } as never), account: down }), ai: fakeAi({ classifier: down }), fetch: down,
    });
    // Then two accounts are closed at Mercury
    await asOwner(() => runSync(E, { ...DAILY, mercury: memoryMercury({ ...MERCURY, accounts: MERCURY.accounts?.slice(0, 1), credit: [] }) }));
    expect(await count("alerts WHERE kind = 'account_gone' AND ref LIKE 'mercury%'")).toBe(2);
    for (let n = 3; n > 0; n--) await lock(shiftPeriod(periodOf(TODAY), -n));
    await db().prepare("DELETE FROM rules").run();
    expect(await chineseOnPages()).toEqual({});
  });

  it("on the pages of a ledger that was written while they read Chinese", async () => {
    const { shop } = await busyLedger("zh-Hant");
    await everyConversation();
    await everyPoint();
    await everyKind(shop);
    const down = async () => { throw new Error("HTTP 500"); };
    await runDaily(envWith(E, backups, brokenMail), { mercury: { accounts: down, page: down, txn: down }, stripe: STRIPES, ai: fakeAi({ classifier: down }), fetch: down });
    await setSetting(db(), "language", "en");
    // The books' own words, the note a renewal is proposed with, and the names a decided 提案 was made under (ADR 14)
    const stays = /^(.* · )?(.*,)?調整 [\d-]+ 的交易：|^上次 [\d-]+ 扣 |^P\d+ · /;
    expect(Object.values(await chineseOnPages()).flat().filter((x) => !stays.test(x))).toEqual([]);
  });

  it("in the mails", async () => {
    const read = () => sent.splice(0).map((m) => ({ subject: m.subject, chinese: chineseIn([m.subject, m.text, m.html, ...(m.attachments ?? []).flatMap((a) => [a.filename, a.content])].join("\n")) }));
    const exported = (async (input) => (urlOf(input).includes("/export") ? Response.json({ success: true, result: { at_bookmark: "b", status: "complete", result: { signed_url: "https://dump.example.com/x.sql" } } }) : new Response("SELECT 1;"))) as typeof fetch;
    const calm = { mercury: memoryMercury(), stripe: STRIPES, ai: AI, fetch: exported };
    read();
    // A quiet day: the backup of the week, then nothing to do (Mercury lists no account, and the ledger has none of its)
    await emptyLedger();
    await db().prepare("DELETE FROM money_accounts WHERE source = 'mercury'").run();
    await setSetting(db(), "email_mode", "daily");
    await runDaily(envWith(E, backups, { STRIPE_ACCOUNTS: "" }), calm);
    expect(read()).toEqual([{ subject: `Ledger Book: weekly backup ${TODAY}`, chinese: [] }, { subject: `Ledger Book: all is well (${TODAY})`, chinese: [] }]);
    // One 提醒事項 due, then a day with much to do
    await ok("/deadlines", { title: "Example renewal", due_date: addDays(TODAY, 5), repeat_months: "0", category: "renewal", note: "" });
    await runDaily(envWith(E, { STRIPE_ACCOUNTS: "" }), calm);
    expect(read()).toEqual([{ subject: "Ledger Book reminder: Example renewal (5 days left)", chinese: [] }]);
    await busyLedger();
    expect(read().map((m) => m.chinese)).toEqual([[], []]);
    // December is closed: the month's archive, with the whole year's
    await emptyLedger();
    const december = `${Number(TODAY.slice(0, 4)) - 1}-12`;
    const t = await upsertSourceTxn(db(), src({ date: `${december}-10`, source_ts: `${december}-10T18:00:00Z` }));
    await updateTxnByUser(db(), t.id, { category_code: "6200" });
    await bankReports("chk", -4900);
    await bankReports("sav", 0);
    await ok(`/periods/${december}/lock`);
    expect(read()).toEqual([{ subject: `Ledger Book: ${december} is closed (with the figures for all of ${december.slice(0, 4)})`, chinese: [] }]);
    expect(chineseIn(await (await ok("/settings/test-email")).text())).toEqual([]);
    expect(read()).toHaveLength(1);
  });

  it("in what refuses a form or a sign-in", async () => {
    const { shop, adjusted } = await busyLedger();
    const [talk] = await everyConversation();
    const month = shiftPeriod(periodOf(TODAY), -1);
    const refused: [path: string, form: Record<string, string>][] = [
      ["/settings", { confidence_threshold: "2" }], ["/settings", { reminder_days: "x" }], ["/settings", { formation_date: "2999-01-01" }], ["/settings", { formation_date: "2026-02-30" }],
      ["/rules", {}], ["/rules", { payee_value: "X" }], ["/rules", { direction: "out", category_code: "6200" }], ["/rules", { payee_value: "X", payee_type: "x", category_code: "6200" }],
      ["/rules", { payee_value: "X", category_code: "6200", amount_min: "9", amount_max: "1" }], ["/rules/none", { payee_value: "X", category_code: "6200" }], ["/rules/none/active", { active: "0" }],
      ["/deadlines", {}], ["/deadlines", { title: "X", due_date: "2026-02-30" }], ["/deadlines", { title: "X", due_date: TODAY, repeat_months: "7" }],
      ...["done", "reopen", "extend", "delete", "category"].map((what): [string, Record<string, string>] => [`/deadlines/none/${what}`, { category: "tax" }]),
      ["/categories", { kind: "expense", code: "1" }], ["/categories", { kind: "expense", code: "6200", name: "X", description: "X" }], ["/categories/none", { name: "X", description: "X" }], ["/categories/9999", { name: "X", description: "X" }],
      ["/transactions", {}], ["/transactions", { account_id: "owner_paid", txn_date: day(5, 1), amount: "1", direction: "out", payee: "X", category_code: "6200" }],
      ["/transactions", { account_id: "owner_paid", txn_date: day(1, 1), amount: "x", direction: "out", payee: "X", category_code: "6200" }],
      [`/transactions/${shop}/edit`, { category_code: "6200", shown: JSON.stringify({ txn_date: day(3, 1), amount_cents: 1, category_code: "9999", note: null }) }],
      ["/transactions/none/edit", { category_code: "6200" }], [`/transactions/${adjusted}/edit`, { category_code: "6200" }], [`/transactions/${shop}/void`, {}], [`/transactions/${adjusted}/adjust`, { category_code: "6200" }],
      [`/transactions/${adjusted}/adjust`, { category_code: "6210", reason: "X" }], [`/transactions/${shop}/category`, { category_code: "none" }], [`/transactions/${shop}/receipts`, {}], ["/receipts/none/delete", {}],
      ["/transactions/none/confirm", {}], [`/transactions/${adjusted}/reclassify`, {}],
      [`/periods/${periodOf(TODAY)}/lock`, {}], [`/periods/${month}/lock`, {}], ["/periods/none/lock", {}], ["/language", { language: "none" }],
      ["/command", {}], [`/command/${talk}`, { text: "x".repeat(9000) }], ["/command/none", { text: "X" }], ["/command/turns/none/retry", {}], ["/command/proposals/none/confirm", {}], ["/command/proposals/none/dismiss", {}],
    ];
    const answers = await Promise.all(refused.map(async ([path, form]) => {
      const r = await post(path, form, { env: E });
      return { path, form, status: r.status, text: await r.text() };
    }));
    expect(answers.filter((a) => a.status < 400)).toEqual([]);
    expect(answers.filter((a) => chineseIn(a.text).length)).toEqual([]);
    // Before the settings are read, the browser's language
    const locked = await get("/", { env: E, auth: true, headers: { "Accept-Language": "en-US,en;q=0.9" } });
    expect([locked.status, chineseIn(await locked.text())]).toEqual([403, []]);
  });
});

describe("in every language", () => {
  it("each page answers, and says which language it is in", async () => {
    const { shop } = await busyLedger();
    await everyConversation();
    await everyPoint();
    await everyKind(shop);
    const paths = Object.values(await addresses()).flatMap((of) => of.slice(0, 5));
    for (const l of EVERY) {
      await setSetting(db(), "language", l);
      for (const path of paths) {
        const r = await get(path, { env: E });
        const answer = await r.text();
        expect(r.status, `${path} in ${l}`).toBeLessThan(500);
        if (answer.startsWith("<!DOCTYPE html>")) expect(answer, path).toContain(`<html lang="${l}"`);
      }
    }
  });

  it.each(EVERY)("a 會計科目 the ledger comes with can be saved as its form shows it: %s", async (l) => {
    await emptyLedger(l);
    const refused = await inLang(l, async () => Promise.all((await getCategories(db())).map((c) => categoryEditProblem(db(), c, editOf(c)))));
    expect(refused.length).toBeGreaterThan(30);
    expect(refused.flatMap((x) => (x ? [x.message] : []))).toEqual([]);
  });
});

describe("in the language of now", () => {
  beforeEach(() => emptyLedger());
  const inBoth = async (path: string) => {
    const read = async (l: Lang) => { await setSetting(db(), "language", l); return (await get(path, { env: E })).text(); };
    return [await read("zh-Hant"), await read("en")];
  };

  it("紀錄 has the whole of the reason why a webhook was not processed", async () => {
    await post("/webhooks/mercury", { a: "1" }, { env: envWith(E, { MERCURY_WEBHOOK_SECRET: "" }) });
    const [zh, en] = await inBoth("/activity?tab=webhook");
    expect(zh).toContain("200 webhook 還沒設定密鑰，事件沒有處理<");
    expect(en).toContain("200 No webhook secret is set, so the event was not processed<");
  });

  it("a rate, the size of a file and whose webhook it was are written as the language writes them", async () => {
    const { id } = await upsertSourceTxn(db(), src({ date: TODAY, amount_cents: 5000 }));
    await categorise(id, "4000");
    await addReceipts(db(), env.BUCKET, id, [PDF]);
    await db().prepare("UPDATE receipts SET size_bytes = 2048").run();
    await db().prepare("INSERT INTO webhook_events (id, event_type, outcome, received_at, source) VALUES ('w1', 'no_secret', '200', ?, 'stripe')").bind(nowIso()).run();
    const read = async (l: Lang, path: string) => {
      await setSetting(db(), "language", l);
      return (await get(path, { env: E })).text();
    };
    const rate = (l: Lang) => `<span>${inLang(l, () => say("費用率"))}</span>`;
    expect(await read("fr", "/")).toContain(`${rate("fr")}<span>0\u00a0%</span>`);
    expect(await read("en", "/")).toContain(`${rate("en")}<span>0%</span>`);
    expect(await read("fr", `/transactions/${id}`)).toContain("2\u00a0ko");
    expect(await read("en", `/transactions/${id}`)).toContain("2 KB");
    expect(await read("en", "/activity?tab=webhook")).toContain(`Stripe: ${inLang("en", () => say("還沒設密鑰（沒處理）"))}`);
    expect(await read("zh-Hant", "/activity?tab=webhook")).toContain("Stripe：還沒設密鑰（沒處理）");
  });

  it("what stands in brackets behind a day or a month begins with a small letter", async () => {
    const ran = (error: string | null) => [{ job: "mercury_sync" as const, started_at: "", finished_at: "2026-03-10T18:00:00Z", status: error ? "failed" as const : "ok" as const, error, stats: null }];
    const last = (l: Lang) => inLang(l, () => [syncSummary(ran(null)), syncSummary(ran("HTTP 500"))]);
    expect(last("en")).toEqual(["2026-03-10 (succeeded)", "2026-03-10 (failed: HTTP 500)"]);
    expect(last("de")).toEqual(["2026-03-10 (erfolgreich)", "2026-03-10 (fehlgeschlagen: HTTP 500)"]);
    const year = Number(TODAY.slice(0, 4)) - 1;
    await lock(`${year}-01`);
    const [zh, en] = await inBoth(`/reports?year=${year}`);
    expect(zh).toContain("1 月（已關帳）</option>");
    expect(en).toContain("Jan (closed)</option>");
  });

  it("the end of a 立刻同步 and its link are two sentences", async () => {
    await syncRequest("q1", nowIso(), "done");
    await db().prepare("UPDATE sync_requests SET round = 2, finished_at = started_at WHERE id = 'q1'").run();
    const [zh, en] = await inBoth("/sync/q1");
    expect(zh).toContain('全部完成（2 輪）。<a href="">重新整理</a>');
    expect(en).toContain('All done (2 rounds). <a href="">Reload</a>');
  });

  it("an answer of the AI without a text says so", async () => {
    const { conversationId } = await inLang("zh-Hant", () => sendMessage(db(), env.BUCKET, scripted({ answer: "" }).agent, { text: "x", files: [] }, TODAY));
    const [zh, en] = await inBoth(`/command/${conversationId}`);
    expect(zh).toContain("（AI 沒有回覆文字）");
    expect(en).toContain("(The AI&#39;s answer had no text)");
  });

  it("the AI 指令 reads the ledger's own reason for a 分類 as the page has it, and an AI's as it was written", async () => {
    const t = await upsertSourceTxn(db(), src({ payee_raw: "STRIPE", amount_cents: 5000 }));
    const reason = async () => JSON.parse(await commandTools(db(), { today: TODAY }).tools.find((x) => x.name === "get_txn")!.run({ id: t.id } as never)).ai_reason;
    await returnToReview(db(), (await getTxn(db(), t.id))!, { code: "8000", by: "fixed", reason: stored(msg("這筆是 Stripe 撥款到 Mercury（內部轉帳）：收入已經記在 Stripe 帳戶，記成收入會算兩次，建議改記 8000。")) });
    expect([await inLang("zh-Hant", reason), await inLang("en", reason)]).toEqual([expect.stringMatching(/^這筆是 Stripe 撥款/), expect.stringMatching(/^This is a Stripe payout/)]);
    await categorise(t.id, "6200", { review: "needs_review", confidence: 0.6 });
    await db().prepare("UPDATE transactions SET ai_reason = '收據' WHERE id = ?").bind(t.id).run();
    expect(await inLang("en", reason)).toBe("收據");
  });

  it.each(TRANSLATED)("the AI 指令 is told what the pages call each name that its instructions quote: %s", async (l) => {
    const prompt = await inLang(l, () => systemPrompt(db(), commandTools(db(), { today: TODAY }).tools));
    const told = new Map([...prompt.matchAll(/^([^\n＝]+)＝(.+)$/gm)].map((m) => [m[1], m[2]]));
    const quoted = new Set([...prompt.matchAll(/「([^」]+)」/g)].map((m) => m[1].replace(/ \d{4}$/, "")));
    // What is quoted but is no name on a page: the guide itself, an example, and how a thing is spoken of
    for (const x of ["系統導覽", "為什麼變成這樣", "金額：-$24.00 → -$25.00", "照記的", "現在算在哪", "確認後才會記帳"]) expect(quoted.delete(x), x).toBe(true);
    // One that is the same in this language (交易 in simplified characters) needs no telling
    expect([...quoted].filter((x) => !told.has(x) && inLang(l, () => say({ text: x as Text })) !== x)).toEqual([]);
    // Not a name on a page, but what every card and refusal calls it
    expect(told.get("提案") ?? "提案").toBe(inLang(l, () => say("提案")));
    expect(told.get("確認全部有把握的")).toBe(inLang(l, () => say({ text: "確認全部有把握的（{n} 筆）", with: { n: "" } })).replace(/ ?[（(].*/, ""));
  });

  it("a 提醒事項 due today: with a capital by itself, without one in a sentence", async () => {
    await ok("/deadlines", { title: "Example renewal", due_date: TODAY, repeat_months: "0", category: "renewal", note: "" });
    expect(await (await get("/deadlines", { env: E })).text()).toContain(">Due today<");
    expect((await inLang("en", () => buildReminderMail(db(), TODAY)))!.subject).toBe("Ledger Book reminder: Example renewal (due today)");
  });
});

describe("what a bank, the owner or an AI wrote stays as they wrote it", () => {
  /** How often `words` stand on the pages of each route, of a ledger that has them wherever someone writes their own */
  async function seen(words: string): Promise<Record<string, number>> {
    await emptyLedger();
    const asked: string[][] = [];
    const ai = fakeAi({
      classifier: async (items) => {
        asked.push(...(items as { account: string; description: string }[]).map((i) => [i.account, i.description]));
        return { model: "example-model", results: items.map((i) => ({ id: i.id, category_code: "6990", confidence: 0.4, reason: words })) };
      },
    });
    const mercury = memoryMercury({
      accounts: [{ ...account("A1", words), currentBalance: 1 }],
      txns: [bank(day(1, 3), -12, words, { bankDescription: words }), bank("not a date", -13, words), bank(day(2, 3), -14, words, { bankDescription: words })],
    });
    await asOwner(() => runSync(envWith(E, { STRIPE_ACCOUNTS: JSON.stringify([{ ...STRIPE, name: words }]) }), { mercury, stripe: STRIPES, ai }));
    expect(asked.map(String).sort()).toEqual([[words, "Example product"], [words, words], [words, words]].map(String).sort());
    for (const [path, code] of [["/categories", "6230"], ["/categories/6060", ""]]) {
      await ok(path, { code, kind: "expense", name: words, description: words, irs_ref: words, active: "1", sort_order: "500" });
    }
    await ok("/transactions", { account_id: "owner_paid", txn_date: day(1, 22), amount: "12.50", direction: "out", payee: words, category_code: "6230", description: words, note: words });
    await ok("/deadlines", { title: words, due_date: addDays(TODAY, 3), repeat_months: "0", category: "other", note: words });
    const [older, newer] = [await txnId(words, day(2, 3)), await txnId(words, day(1, 3))];
    await updateTxnByUser(db(), older, { category_code: "6060" });
    await lock(periodOf(day(2, 3)));
    await ok(`/transactions/${older}/adjust`, { category_code: "6230", reason: words });
    const { agent } = scripted({ steps: [["propose_category_change", { txn_id: newer, category_code: "6230", reason: words }]], answer: words });
    const { turn } = await asOwner(() => sendMessage(db(), env.BUCKET, agent, { text: words, files: [] }, TODAY));
    await ok(`/command/proposals/${turn.proposals[0].id}/confirm`, { category_code: "6230", reason: words });

    const found: Record<string, number> = {};
    for (const [route, paths] of Object.entries(await addresses())) {
      for (const path of paths) {
        const r = await get(path, { env: E });
        if (r.status >= 500) throw new Error(`${path}: ${r.status}`);
        // A page, a CSV and JSON (also one in another) each write a quotation mark their own way, and a payee is also read in capitals
        found[route] = (found[route] ?? 0) + (await r.text()).replace(/\\*&quot;|""|\\+"/g, '"').toLowerCase().split(words).length - 1;
      }
    }
    return found;
  }

  it.each(["收據", '{"text":"收據"}', '{"text":"a","of":1}'])("also when it is %s", async (words) => {
    const any = await seen("例子");
    expect(any["/transactions/:id"]).toBeGreaterThan(9);
    expect(await seen(words)).toEqual(any);
  });
});
