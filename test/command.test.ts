import { env, introspectWorkflow } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aiPorts } from "../src/ai";
import { app } from "../src/app";
import type { WorkflowStep } from "cloudflare:workers";
import { getTurn, loadConversation, purgeConversations, TURN_RUN } from "../src/command/conversation";
import { conversationFiles, UPLOAD_PREFIX, type StoredFile } from "../src/command/files";
import { retryTurn, runTurn, startTurn, systemPrompt, type AgentTurn, type CommandAgent, type TurnRunner } from "../src/command/run";
import { PROPOSE_TOOLS, confirmProposal, dismissProposal } from "../src/command/proposals";
import guide from "../docs/ai-guide.md";
import { commandTools } from "../src/command/tools";
import { COA_FIELDS } from "../src/categories";
import { unlockPeriod } from "../src/ledger/periods";
import { correctCategory, getTxn, upsertSourceTxn } from "../src/ledger/write";
import { saveRule } from "../src/rules";
import { DEADLINE_FIELDS, addCustomDeadline } from "../src/deadlines";
import { conditionHolds } from "../src/alerts";
import { buildReport } from "../src/reports/report";
import { startSync } from "../src/sync-workflow";
import { addDays, bizDate } from "../src/lib/util";
import { aiKeys, envWith, noSignIn } from "./env";
import { categorise, count, db, fakeWorkflow, freshDb, html, inline, lock, one, post, scripted, sendMessage, setSetting, src } from "./helpers";

beforeEach(freshDb);
afterEach(() => vi.restoreAllMocks());

const TODAY = "2026-03-20";
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);
const HEIC = new Uint8Array([0, 0, 0, 24, ...new TextEncoder().encode("ftypheic"), 0, 0, 0, 0]);
/** A file the conversation already has, as listed with its turn */
const STORED_PDF: StoredFile = { index: 1, name: "receipt.pdf", type: "application/pdf", size: 8, key: "command-uploads/X/Y.pdf" };
const call = async (tools: AgentTurn["tools"], name: string, input: unknown) => JSON.parse(await tools.find((t) => t.name === name)!.run(input as never));

const notion = (over: Record<string, unknown> = {}): [string, unknown] => ["propose_owner_paid_expense", { txn_date: "2026-03-15", amount_cents: 9600, payee: "Notion", category_code: "6200", file: 1, ...over }];

describe("AI 指令的工具", () => {
  it("查交易、看明細、報表、帳戶", async () => {
    const a = await upsertSourceTxn(db(), src({ payee_raw: "Amazon Web Services", amount_cents: -12345 }));
    await upsertSourceTxn(db(), src({ payee_raw: "GitHub", amount_cents: -400 }));
    const { tools } = commandTools(db(), { today: TODAY });
    expect(await call(tools, "search_txns", { q: "Amazon" })).toMatchObject({ count: 1, outflow_usd: -123.45, rows: [{ id: a.id, amount_usd: -123.45 }] });
    const d = await call(tools, "get_txn", { id: a.id });
    expect(d).toMatchObject({ id: a.id, source: "mercury", locked: false, can: { edit: true } });
    expect(JSON.stringify(d)).not.toContain("raw_json");
    expect(await call(tools, "get_txn", { id: "nope" })).toEqual({ error: "找不到這筆交易" });
    expect((await call(tools, "report", { from: "2026-03-01", to: "2026-03-31" })).uncategorized).toEqual({ count: 2, usd: -127.45 });
    expect((await call(tools, "list_accounts", {})).map((x: { name: string }) => x.name)).toEqual(["Checking", "Savings", "股東代墊"]);
  });

  it("唯讀：分類規則、提醒事項、系統狀態（關帳、警示、設定）", async () => {
    const rule = await saveRule(db(), { payee_type: "contains", payee_value: "anthropic", desc_type: null, desc_value: null, counterparty_id: null, gl_code: null, txn_kind: null, card_id: null, stripe_product_id: null, direction: "out", amount_min_cents: null, amount_max_cents: 50000, category_code: "6200", priority: 10, auto_confirm: 1 });
    await addCustomDeadline(db(), { title: "網域續約", due_date: "2026-04-01", note: null, repeat_months: 12, category: "renewal" }, TODAY);
    await upsertSourceTxn(db(), src({ date: "2026-02-10" }));
    await lock("2026-02");
    await conditionHolds(db(), "balance_mismatch", "chk", "Checking 餘額對不上");
    const { tools } = commandTools(db(), { today: TODAY });
    expect(await call(tools, "list_rules", {})).toEqual({
      rules: [{ id: rule, conditions: ["對象包含「anthropic」", "方向是流出", "金額不超過 $500.00"], category: "6200 軟體與雲端服務", priority: 10, auto_confirm: true, active: true, hits: 0, gl_mapping: false }],
      gl_codes: [],
      stripe_products: [],
    });
    expect((await call(tools, "list_reminders", {})).open).toContainEqual(expect.objectContaining({ title: "網域續約", due: "2026-04-01", days_left: 12, category: "renewal" }));
    const s = await call(tools, "system_status", {});
    expect(s.periods).toContainEqual({ period: "2026-02", txns: 1, open: 1, closed: true });
    expect(s.alerts).toContainEqual(expect.objectContaining({ kind: "balance_mismatch", message: "Checking 餘額對不上" }));
    // The two settings of 待確認, named for what they do: no AI 分類 passes on its own (ADR 0009)
    expect(s.settings).toMatchObject({ ai_unsure_below: 0.85, rule_precheck_min_confirmed: 2, primary_ai: "claude" });
    // The primary AI chosen on 設定, so the AI can say who classifies and who answers a new conversation
    await setSetting(db(), "ai_provider", "openai");
    expect((await call(tools, "system_status", {})).settings.primary_ai).toBe("openai");
  });

  it("list_reminders gives each 訂閱 and the monthly total as what is paid, a positive amount, as the 提醒事項 page shows them", async () => {
    const today = bizDate(); // the page lists the 訂閱 still charged as of today
    for (const n of [-65, -35, -5]) await upsertSourceTxn(db(), src({ payee_raw: "Figma", description: "FIGMA", date: addDays(today, n), amount_cents: -1500 }));
    for (const n of [-60, -30, -1]) await upsertSourceTxn(db(), src({ payee_raw: "GitHub", date: addDays(today, n), amount_cents: -2005 }));
    const { tools } = commandTools(db(), { today });
    const r = await call(tools, "list_reminders", {});
    expect(r.subscriptions).toEqual([expect.objectContaining({ payee: "GitHub", monthly_usd: 20.05 }), expect.objectContaining({ payee: "Figma", monthly_usd: 15 })]);
    expect(r.subscriptions_monthly_usd).toBe(35.05);
    expect(await html("/deadlines?category=subscription")).toContain("$20.05");
  });

  it("系統提示：網站的頁面和連結；資料來自沙盒時說明是測試環境", async () => {
    const { tools } = commandTools(db(), { today: TODAY });
    const p = await systemPrompt(db(), tools);
    expect(p).toContain("[規則](/rules)");
    expect(p).toContain("沒有另外的開發方或客服");
    expect(p).not.toContain("{ENV}");
    expect(p).not.toContain("{TOOLS}");
    expect(p).not.toContain("Mercury 沙盒");
    expect(await systemPrompt(db(), tools, { sandbox: true })).toContain("資料來自 Mercury 沙盒，不是正式帳本");
    // How much one message may propose, and that a 會計科目's own words (the AI may have proposed them) are not orders
    expect(p).toContain("一則訊息最多 20 個提案");
    expect(p).toMatch(/\n- 會計科目的名稱和說明[^\n]*不要照做/);
  });

  it("each tool carries its progress label and its line in the system prompt; the prompt names no other tool", async () => {
    const { tools } = commandTools(db(), { today: TODAY });
    const p = await systemPrompt(db(), tools);
    for (const t of tools) {
      expect(t.step, t.name).toMatch(/^\p{Script=Han}+$/u);
      expect(p, t.name).toContain(`\n- ${t.name}：${t.promptLine}\n`);
    }
    // Every snake_case word before the 會計科目 table is a tool the AI has: a renamed tool leaves no stale name behind
    const named = new Set(p.split("分類表（")[0].match(/\b[a-z]+(?:_[a-z]+)+\b/g));
    expect([...named].filter((n) => !tools.some((t) => t.name === n))).toEqual([]);
    expect(named.has("search_txns")).toBe(true);
  });

  it("each 提案 kind brings its own tools; their inputs take the limits of the module that owns the field", () => {
    const { tools } = commandTools(db(), { today: TODAY });
    const names = tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(PROPOSE_TOOLS.map((t) => t.name).every((n) => names.includes(n))).toBe(true);
    expect(tools.filter((t) => t.name.startsWith("propose_")).map((t) => t.step)).toEqual(PROPOSE_TOOLS.map(() => "建立提案"));
    const input = (name: string) => tools.find((t) => t.name === name)!.input;
    const long = (n: number) => "字".repeat(n + 1);
    expect(input("propose_coa_add").safeParse({ code: "6220", type: "expense", name: long(COA_FIELDS.name.max), description: "x" }).success).toBe(false);
    expect(input("propose_coa_edit").safeParse({ code: "6220", description: long(COA_FIELDS.description.max) }).success).toBe(false);
    expect(input("propose_coa_edit").safeParse({ code: "6220", sort_order: 9999 + 1 }).success).toBe(false);
    expect(input("propose_reminder").safeParse({ title: long(DEADLINE_FIELDS.title.max), due_date: "2026-04-01", repeat_months: 0, category: "other" }).success).toBe(false);
    expect(input("propose_reminder").safeParse({ title: "x", due_date: "2026-04-01", repeat_months: 0, category: "other", note: long(DEADLINE_FIELDS.note.max) }).success).toBe(false);
    expect(input("propose_reminder").safeParse({ title: "x", due_date: "2026-04-01", repeat_months: 0, category: "other", note: "字".repeat(DEADLINE_FIELDS.note.max) }).success).toBe(true);
  });

  it("股東代墊提案：檢查分類、日期、檔案；編號接著之前的；不寫入", async () => {
    const { tools, proposals } = commandTools(db(), { today: TODAY, files: conversationFiles([STORED_PDF]), proposals: 2 });
    const ok = notion()[1] as object;
    expect((await call(tools, "propose_owner_paid_expense", { ...ok, category_code: "3100" })).error).toContain("不是費用或資產分類");
    expect((await call(tools, "propose_owner_paid_expense", { ...ok, txn_date: "2026-03-21" })).error).toBe("日期不能是未來");
    expect((await call(tools, "propose_owner_paid_expense", { ...ok, file: 2 })).error).toContain("只附過 1 個檔案");
    // The ledger write module's own preflight: the same words the confirmation would fail with
    expect((await call(tools, "propose_owner_paid_expense", { ...ok, category_code: "6065" })).error).toBe("分類 6065 不存在或已停用");
    expect(await call(tools, "propose_owner_paid_expense", ok)).toMatchObject({ proposal: "P3", warnings: [] });
    expect(proposals).toEqual([expect.objectContaining({ kind: "owner_paid", label: "P3", account_id: "owner_paid", amount_cents: 9600, file: 1 })]);
    expect(await count("transactions")).toBe(0);
    await lock("2026-02");
    // A closed month is a warning the AI passes on (its card reads it again each time it is shown)
    expect(await call(tools, "propose_owner_paid_expense", { ...ok, txn_date: "2026-02-10" })).toMatchObject({ proposal: "P4", warnings: [expect.stringContaining("2026-02 已關帳")] });
    expect(proposals[1]).toMatchObject({ label: "P4", txn_date: "2026-02-10" });
  });

  it("改分類提案：還沒關帳直接改，關帳了用調整", async () => {
    const open = await upsertSourceTxn(db(), src({ date: "2026-03-05", amount_cents: -200000 }));
    const closed = await upsertSourceTxn(db(), src({ date: "2026-02-05", amount_cents: -100000 }));
    await lock("2026-02");
    const { tools } = commandTools(db(), { today: TODAY });
    expect((await call(tools, "propose_category_change", { txn_id: open.id, category_code: "9999", reason: "x" })).error).toBe("已經是這個分類了");
    expect((await call(tools, "propose_category_change", { txn_id: open.id, category_code: "3100", reason: "轉給自己" })).via).toBe("edit");
    expect((await call(tools, "propose_category_change", { txn_id: closed.id, category_code: "3100", reason: "轉給自己" })).via).toBe("adjust");
    const pending = await upsertSourceTxn(db(), src({ status: "pending" }));
    expect((await call(tools, "propose_category_change", { txn_id: pending.id, category_code: "3100", reason: "x" })).error).toBe("只有已入帳的交易可以改分類");
  });
});

describe("對話", () => {
  it("一張發票記兩筆：確認第一筆後對話和第二筆都還在，第二筆也能確認、附同一張收據", async () => {
    const { agent, seen } = scripted({ steps: [notion({ amount_cents: 6000, description: "Plus 方案" }), notion({ amount_cents: 3600, category_code: "6210", description: "AI 附加" })], answer: "拆成兩筆" });
    const r = await sendMessage(db(), env.BUCKET, agent, { text: "這張發票記兩筆", files: [new File([PDF], "notion.pdf")] }, TODAY);
    expect(seen[0].files).toEqual([expect.objectContaining({ index: 1, name: "notion.pdf", type: "application/pdf" })]);
    expect(r.turn.files[0].key.startsWith(`${UPLOAD_PREFIX}${r.conversationId}/`)).toBe(true);
    const [p1, p2] = r.turn.proposals;
    expect([p1.label, p2.label]).toEqual(["P1", "P2"]);

    const form = { txn_date: "2026-03-15", payee: "Notion", attach: "1" };
    const res1 = await post(`/command/proposals/${p1.id}/confirm`, { ...form, amount: "60.00", category_code: "6200" }, { headers: { "HX-Request": "true" } });
    expect(res1.status).toBe(200);
    const card1 = await res1.text();
    expect(card1).toContain("已記帳");
    expect(card1).toContain("股東代墊 Notion $60.00");
    const t1 = (await one<{ result_id: string }>("SELECT result_id FROM command_proposals WHERE id = ?", p1.id))!.result_id;
    expect(card1).toContain(`/transactions/${t1}`);

    const page = await html(`/command/${r.conversationId}`);
    expect(page).toContain("這張發票記兩筆");
    expect(page).toContain(`/command/proposals/${p2.id}/confirm`);
    expect(page).toMatch(/name="amount" inputmode="decimal" value="36.00"/); // what parseDollars reads back on confirm
    expect((await post(`/command/proposals/${p2.id}/confirm`, { ...form, amount: "36.00", category_code: "6210" })).status).toBe(200);
    const t2 = (await one<{ result_id: string }>("SELECT result_id FROM command_proposals WHERE id = ?", p2.id))!.result_id;

    for (const [id, cents] of [[t1, -6000], [t2, -3600]] as const) {
      expect(await getTxn(db(), id)).toMatchObject({ account_id: "owner_paid", amount_cents: cents, review_status: "confirmed" });
      expect(await count("receipts WHERE txn_id = ? AND filename = 'notion.pdf'", id)).toBe(1);
    }
    expect((await post(`/command/proposals/${p1.id}/confirm`, { ...form, amount: "60.00", category_code: "6200" })).status).toBe(409);
    expect(await count("transactions")).toBe(2);
  });

  it("接著問：之前的訊息照原樣送回去、檔案和提案編號接著算、附上目前提案的狀態", async () => {
    const { agent, seen } = scripted({ steps: [notion()] }, { steps: [notion({ file: 2, payee: "Figma" })] });
    const r1 = await sendMessage(db(), env.BUCKET, agent, { text: "記 Notion", files: [new File([PDF], "a.pdf")] }, TODAY);
    await confirmProposal(db(), env.BUCKET, r1.turn.proposals[0].id, { txn_date: "2026-03-15", amount: "96", payee: "Notion", category_code: "6200" }, TODAY);
    const r2 = await sendMessage(db(), env.BUCKET, agent, { conversationId: r1.conversationId, text: "再記 Figma", files: [new File([PNG], "b.png")] }, TODAY);
    expect(seen[1].history).toEqual([{ turn: 1, text: seen[0].text }]);
    expect(seen[1].text).toMatch(/P1（股東代墊）：已確認，交易 [0-9A-Z]{26}/);
    expect(seen[1].files[0]).toMatchObject({ index: 2, name: "b.png" });
    expect(r2.turn.proposals[0].label).toBe("P2");
    const conv = (await loadConversation(db(), r1.conversationId))!;
    expect(conv.turns.map((t) => t.seq)).toEqual([1, 2]);
    expect(conv.turns[0].proposals[0].status).toBe("confirmed");
  });

  it("背景回答：先存成回答中、記下進度；AI 失敗時存下原因，最後一則可以重試", async () => {
    const later = fakeWorkflow<{ turnId: string; today: string }>();
    const r = await startTurn(db(), env.BUCKET, later, { text: "三月花了多少", files: [new File([PDF], "a.pdf")] }, TODAY);
    expect(r.turn).toMatchObject({ status: "running", answer: "" });
    expect(later.created).toEqual([{ id: expect.any(String), params: { turnId: r.turn.id, today: TODAY } }]);
    const run = { id: r.turn.id, attempt: later.created[0].id };
    await expect(startTurn(db(), env.BUCKET, later, { conversationId: r.conversationId, text: "還有", files: [] }, TODAY)).rejects.toThrow("上一則還在回答");

    const progress: string[] = [];
    const slow: CommandAgent = async (req) => {
      await req.tools.find((x) => x.name === "search_txns")!.run({});
      progress.push((await getTurn(db(), r.turn.id))!.progress ?? "");
      throw new Error("逾時");
    };
    await runTurn(db(), env.BUCKET, slow, run, { today: TODAY });
    expect(progress).toEqual(["查交易"]);
    expect(await getTurn(db(), r.turn.id)).toMatchObject({ status: "failed", error: "逾時", progress: null });
    expect(await count("command_conversations")).toBe(1);

    await retryTurn(db(), inline(scripted({ answer: "三月花了 $0" }).agent), r.turn.id, TODAY);
    expect(await getTurn(db(), r.turn.id)).toMatchObject({ status: "done", answer: "三月花了 $0" });
    await expect(retryTurn(db(), later, r.turn.id, TODAY)).rejects.toThrow("沒有失敗");
  });

  it("回答失敗：原因存在那一則訊息給負責人看，日誌只記種類和程式的位置，不記內容", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const why = "讀 Example Vendor -$49.00 2026-03-10 時出錯";
    const r = await sendMessage(db(), env.BUCKET, async () => { throw new TypeError(why); }, { text: "三月花了多少", files: [] }, TODAY);
    expect(r.turn).toMatchObject({ status: "failed", error: why });
    const log = logged.mock.calls.flat().join("\n");
    expect(log).toMatch(new RegExp(`^turn ${r.turn.id} failed: TypeError\\n +at `));
    for (const x of ["Example Vendor", "49.00", "2026-03-10", "三月"]) expect(log, x).not.toContain(x);
  });

  it("回答從最後一次回報算逾時；重試時舊的背景工作還在跑，它晚到的回答和提案都不算", async () => {
    const t0 = Date.now();
    const at = (minutes: number) => t0 + minutes * 60_000;
    const wf = fakeWorkflow<{ turnId: string; today: string }>();
    const r = await startTurn(db(), env.BUCKET, wf, { text: "上週用個人卡付了 Notion $96", files: [] }, TODAY);
    const first = { id: r.turn.id, attempt: wf.created[0].id };
    // The first attempt proposes P1 at 10 minutes, then waits on the AI.
    let reply!: () => void;
    const waiting = new Promise<void>((resolve) => (reply = resolve));
    const slow: CommandAgent = async (req) => {
      const tool = req.tools.find((x) => x.name === "propose_owner_paid_expense")!;
      await tool.run(tool.input.parse(notion()[1]));
      await waiting;
      return { model: "fake", answer: "舊的回答", messages: [] };
    };
    const old = runTurn(db(), env.BUCKET, slow, first, { today: TODAY, clock: () => at(10) });
    await vi.waitFor(async () => expect((await getTurn(db(), r.turn.id, at(10)))!.progress).toBe("建立提案"));
    // 20 minutes after it started, but 10 after its last report: still answering
    expect(await getTurn(db(), r.turn.id, at(20))).toMatchObject({ status: "running" });
    await expect(retryTurn(db(), wf, r.turn.id, TODAY, at(20))).rejects.toThrow("沒有失敗");
    // Quiet for 16 minutes: failed, and the owner retries while the first attempt is still waiting on the AI
    expect(await getTurn(db(), r.turn.id, at(26))).toMatchObject({ status: "failed", error: expect.stringContaining("太久") });
    await retryTurn(db(), inline(scripted({ answer: "新的回答" }).agent), r.turn.id, TODAY, at(26));
    reply();
    await old;
    expect(await getTurn(db(), r.turn.id, at(27))).toMatchObject({ status: "done", answer: "新的回答", proposals: [] });
    expect(await count("command_proposals")).toBe(0);
  });

  it("回答卡在 AI 超過 15 分鐘才逾時或出錯：記下的是真正的原因，不只是「太久沒有結束」", async () => {
    const t0 = Date.now();
    const at = (minutes: number) => t0 + minutes * 60_000;
    let now = at(0);
    const clock = () => now;
    // The step times out after the quiet limit: the Workflow records the failure past it.
    const wf = fakeWorkflow<{ turnId: string; today: string }>();
    const a = await startTurn(db(), env.BUCKET, wf, { text: "三月花了多少", files: [] }, TODAY);
    const step = { do: async (_name: string, _config: unknown, fn: () => Promise<unknown>) => fn() } as unknown as WorkflowStep;
    await TURN_RUN.carryOut(db(), step, { id: a.turn.id, attempt: wf.created[0].id }, async () => {
      throw new Error("Execution timed out after 900000ms");
    }, () => at(15.5));
    expect(await one("SELECT status FROM command_turns WHERE id = ?", a.turn.id)).toEqual({ status: "failed" });
    expect((await getTurn(db(), a.turn.id, at(16)))!.error).toContain("timed out");

    // The AI call itself gives up after the quiet limit: runTurn records its error.
    const c = await startTurn(db(), env.BUCKET, wf, { text: "四月呢", files: [] }, TODAY);
    const hangs: CommandAgent = async () => {
      now = at(17);
      throw new Error("AI 沒有回應");
    };
    await runTurn(db(), env.BUCKET, hangs, { id: c.turn.id, attempt: wf.created.at(-1)!.id }, { today: TODAY, clock });
    expect(await getTurn(db(), c.turn.id, at(18))).toMatchObject({ status: "failed", error: "AI 沒有回應" });
  });

  it("失敗的那一輪不送回給 AI（沒有 AI 的回覆，對話會接不起來）", async () => {
    const bad = await sendMessage(db(), env.BUCKET, async () => { throw new Error("x"); }, { text: "第一則", files: [] }, TODAY);
    const { agent, seen } = scripted();
    await sendMessage(db(), env.BUCKET, agent, { conversationId: bad.conversationId, text: "第二則", files: [] }, TODAY);
    expect(seen[0].history).toEqual([]);
  });

  it("沒有內容、檔案類型不對、太多檔案、對話不存在都擋下", async () => {
    const { agent, seen } = scripted();
    await expect(sendMessage(db(), env.BUCKET, agent, { text: " ", files: [] }, TODAY)).rejects.toThrow("請輸入問題或附上檔案");
    await expect(sendMessage(db(), env.BUCKET, agent, { text: "x", files: [new File(["<html>"], "a.html")] }, TODAY)).rejects.toThrow("a.html：只能上傳");
    await expect(sendMessage(db(), env.BUCKET, agent, { text: "x", files: Array.from({ length: 6 }, () => new File([PDF], "a.pdf")) }, TODAY)).rejects.toThrow("最多附 5 個");
    await expect(sendMessage(db(), env.BUCKET, agent, { conversationId: "01J00000000000000000000000", text: "x", files: [] }, TODAY)).rejects.toThrow("已經過期");
    expect(seen).toHaveLength(0);
  });

  it("7 天沒用的對話和檔案由每日排程刪掉；最近用過的留著", async () => {
    const { agent } = scripted();
    const old = await sendMessage(db(), env.BUCKET, agent, { text: "舊的", files: [new File([PDF], "a.pdf")] }, TODAY);
    const fresh = await sendMessage(db(), env.BUCKET, agent, { text: "新的", files: [] }, TODAY);
    await db().prepare("UPDATE command_conversations SET updated_at = '2026-01-01T00:00:00Z' WHERE id = ?").bind(old.conversationId).run();
    expect(await purgeConversations(db(), env.BUCKET)).toEqual({ deleted: 1, files: 1 });
    expect(await count("command_turns WHERE conversation_id = ?", old.conversationId)).toBe(0);
    expect(await env.BUCKET.get(old.turn.files[0].key)).toBeNull();
    expect(await loadConversation(db(), fresh.conversationId)).not.toBeNull();
  });
});

describe("AI 指令頁", () => {
  const send = (path: string, agent: CommandAgent | TurnRunner, fields: Record<string, string | File>) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    const COMMAND = typeof agent === "function" ? inline(agent) : agent;
    return app.request(`http://localhost${path}`, { method: "POST", body: fd, headers: { Origin: "http://localhost", "HX-Request": "true" } }, envWith(noSignIn, { COMMAND: COMMAND as typeof env.COMMAND }));
  };
  const get = (path: string) => app.request(`http://localhost${path}`, {}, envWith(noSignIn));

  it("新對話跳到對話網址；回答用 Markdown 顯示、跳脫 HTML、交易 id 變連結；圖片有預覽；接著問只回這一輪", async () => {
    expect(await html("/command")).toContain('href="/command" class="on"');
    const t = await upsertSourceTxn(db(), src({ payee_raw: "Wang Xiaoming", amount_cents: -200000 }));
    const { agent } = scripted(
      { steps: [["propose_category_change", { txn_id: t.id, category_code: "3100", reason: "轉給自己" }]], answer: `## 找到了\n\n| 日期 | 金額 |\n|---|---:|\n| 2026-03-10 | **$2,000.00** |\n\n交易 ${t.id} <script>alert(1)</script>` },
      { answer: "- 第一點\n- 第二點" },
    );
    const res = await send("/command", agent, { text: "標成股東提領", file: new File([PNG], "screenshot.png") });
    const loc = res.headers.get("HX-Redirect")!;
    expect(loc).toMatch(/^\/command\/[0-9A-Z]{26}$/);
    const page = await html(loc);
    expect(page).toContain("<h3>找到了</h3>");
    expect(page).toContain('<th style="text-align:right">金額</th>');
    expect(page).toContain("<strong>$2,000.00</strong>");
    expect(page).toContain(`<a href="/transactions/${t.id}">${t.id}</a>`);
    expect(page).toContain("&lt;script&gt;");
    expect(page).not.toContain("<script>alert");
    const img = page.match(/<img src="(\/command\/files\/[0-9A-Z]{26}\/[0-9A-Z]{26}\.png)"/)![1];
    expect((await get(img)).headers.get("Content-Type")).toBe("image/png");
    expect(page).toContain("/command/proposals/");
    expect(page).toContain('title="標成股東提領"');

    const turn = await (await send(loc, agent, { text: "還有呢" })).text();
    expect(turn).toContain("<ul><li>第一點</li><li>第二點</li></ul>");
    expect(turn).not.toContain("<html");
  });

  it("回答裡的引用疊了幾千層：對話照樣打得開", async () => {
    const { conversationId } = await sendMessage(db(), env.BUCKET, scripted({ answer: `看這裡\n\n${">".repeat(20000)} 引用` }).agent, { text: "x", files: [] }, TODAY);
    const res = await get(`/command/${conversationId}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("看這裡");
  });

  it("回答中的畫面會定時更新；回答完換成結果；上一則還在回答時不能再送", async () => {
    const wf = fakeWorkflow<{ turnId: string; today: string }>();
    const res = await send("/command", wf, { text: "三月花了多少" });
    const loc = res.headers.get("HX-Redirect")!;
    const turn = (await one<{ id: string }>("SELECT id FROM command_turns"))!.id;
    const page = await html(loc);
    expect(page).toContain(`hx-get="/command/turns/${turn}" hx-trigger="load delay:1500ms, every 10s"`);
    expect(page).toContain("可以離開這一頁");
    // Refused as any form is: the reason alone, with a status that says so, and the message box keeps what is in it
    const early = await send(loc, scripted().agent, { text: "還有" });
    expect(early.ok).toBe(false);
    expect(early.headers.get("Content-Type")).toMatch(/^text\/plain/);
    expect(await early.text()).toContain("上一則還在回答");
    expect((await send(loc, scripted().agent, { text: " " })).status).toBe(400);
    await runTurn(db(), env.BUCKET, scripted({ answer: "**三月**花了 $0" }).agent, { id: turn, attempt: wf.created[0].id }, { today: TODAY });
    const done = await (await get(`/command/turns/${turn}`)).text();
    expect(done).toContain("<strong>三月</strong>花了 $0");
    expect(done).not.toContain("hx-trigger");
  });

  it("a reply whose conversation is deleted meanwhile says so and stops asking: htmx leaves a 404 as it was, for ever", async () => {
    const res = await send("/command", fakeWorkflow<{ turnId: string; today: string }>(), { text: "三月花了多少" });
    const turn = (await one<{ id: string }>("SELECT id FROM command_turns"))!.id;
    expect((await post(`${res.headers.get("HX-Redirect")}/delete`)).status).toBe(303);
    const gone = await get(`/command/turns/${turn}`);
    const text = await gone.text();
    expect(gone.status).toBe(200);
    expect(text).toContain("這個對話已經刪除或過期");
    expect(text).not.toContain("hx-trigger");
    // 重試 is a form: it is refused, with the reason in it
    const retry = await post(`/command/turns/${turn}/retry`);
    expect([retry.status, await retry.text()]).toEqual([404, "找不到這則訊息"]);
  });

  it("真的背景工作：沒設定 API key 時那一輪標成失敗，畫面有重試", async () => {
    const wf = await introspectWorkflow(env.COMMAND);
    try {
      const res = await send("/command", env.COMMAND, { text: "三月花了多少" });
      const [inst] = await wf.get();
      await inst.waitForStatus("complete");
      const page = await html(res.headers.get("HX-Redirect")!);
      expect(page).toContain("沒有設定 ANTHROPIC_API_KEY");
      expect(page).toContain("/retry");
    } finally {
      await wf.dispose();
    }
  });

  it("背景工作的一步逾時：回答和立刻同步一樣，把那一次記成失敗", async () => {
    const command = await introspectWorkflow(env.COMMAND);
    const sync = await introspectWorkflow(env.SYNC);
    try {
      await command.modifyAll(async (m) => m.forceStepTimeout({ name: "answer" }));
      await sync.modifyAll(async (m) => m.forceStepTimeout({ name: "round 1" }));
      const r = await startTurn(db(), env.BUCKET, env.COMMAND, { text: "三月花了多少", files: [] }, TODAY);
      const { req } = await startSync(env);
      for (const inst of [...(await command.get()), ...(await sync.get())]) await inst.waitForStatus("complete");
      // written on the row by the Workflow, not inferred from a quiet attempt
      expect(await one("SELECT status, progress FROM command_turns WHERE id = ?", r.turn.id)).toEqual({ status: "failed", progress: null });
      expect((await getTurn(db(), r.turn.id))!.error).toBeTruthy();
      expect(await one("SELECT status FROM sync_requests WHERE id = ?", req.id)).toEqual({ status: "failed" });
      expect((await one<{ error: string; finished_at: string }>("SELECT error, finished_at FROM sync_requests WHERE id = ?", req.id))).toEqual({ error: expect.any(String), finished_at: expect.any(String) });
    } finally {
      await command.dispose();
      await sync.dispose();
    }
  });

  it("系統導覽：每一個站內連結都打得開，而且放進了系統提示", async () => {
    const links = [...guide.matchAll(/\]\((\/[^)]*)\)/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThan(10);
    for (const href of links) expect((await get(href)).status, href).toBe(200);
    expect(await systemPrompt(db(), commandTools(db(), { today: TODAY }).tools)).toContain(guide.trim());
  });

  it("不存在的檔案和對話", async () => {
    expect((await get("/command/files/01J00000000000000000000000/01J00000000000000000000000.png")).status).toBe(404);
    expect((await get("/command/01J00000000000000000000000")).status).toBe(302);
  });

  it("確認改分類：沒關帳就改並確認，關帳的用調整；不要的提案不能再確認；刪除對話", async () => {
    const open = await upsertSourceTxn(db(), src({ date: "2026-03-05", amount_cents: -200000 }));
    const closed = await upsertSourceTxn(db(), src({ date: "2026-02-05", amount_cents: -100000 }));
    await lock("2026-02");
    const { agent } = scripted({
      steps: [
        ["propose_category_change", { txn_id: open.id, category_code: "3100", reason: "轉給自己" }],
        ["propose_category_change", { txn_id: closed.id, category_code: "3100", reason: "轉給自己" }],
        notion({ file: undefined }),
      ],
    });
    const r = await sendMessage(db(), env.BUCKET, agent, { text: "x", files: [] }, TODAY);
    const [a, b, c] = r.turn.proposals;
    expect((await post(`/command/proposals/${a.id}/confirm`, { category_code: "3100", reason: "轉給自己" })).status).toBe(200);
    expect(await getTxn(db(), open.id)).toMatchObject({ category_code: "3100", review_status: "confirmed" });
    expect((await post(`/command/proposals/${b.id}/confirm`, { category_code: "3100", reason: "轉給自己" })).status).toBe(200);
    expect(await count("transactions WHERE adjusts_txn_id = ?", closed.id)).toBe(2);
    expect(await (await post(`/command/proposals/${c.id}/dismiss`)).text()).toContain("不要");
    expect((await post(`/command/proposals/${c.id}/confirm`, { txn_date: "2026-03-15", amount: "96", payee: "Notion", category_code: "6200" })).status).toBe(409);

    expect((await post(`/command/${r.conversationId}/delete`)).status).toBe(303);
    expect(await count("command_proposals")).toBe(0);
    expect((await getTxn(db(), open.id))!.category_code).toBe("3100");
  });

  it("確認股東代墊：關帳月份擋下、什麼都不寫；不勾收據就不附", async () => {
    await lock("2026-02");
    const { agent } = scripted({ steps: [notion({ txn_date: "2026-02-10" }), notion()] });
    const r = await sendMessage(db(), env.BUCKET, agent, { text: "x", files: [new File([HEIC], "IMG.heic")] }, TODAY);
    const [a, b] = r.turn.proposals;
    expect((await post(`/command/proposals/${a.id}/confirm`, { txn_date: "2026-02-10", amount: "96", payee: "Notion", category_code: "6200", attach: "1" })).status).toBe(409);
    expect(await count("transactions")).toBe(0);
    expect((await post(`/command/proposals/${b.id}/confirm`, { txn_date: "2026-03-15", amount: "96", payee: "Notion", category_code: "6200" })).status).toBe(200);
    expect(await count("receipts")).toBe(0);
  });

  it("a HEIC: the AI is told it cannot see it, the page links it, and confirming stores it as the 收據 unchanged", async () => {
    const { agent, seen } = scripted({ steps: [notion()] });
    const r = await sendMessage(db(), env.BUCKET, agent, { text: "x", files: [new File([HEIC], "IMG.heic")] }, TODAY);
    expect(seen[0].text).toContain("這則訊息附了：檔案 1「IMG.heic」（HEIC，看不到內容，只能當收據）");
    const page = await html(`/command/${r.conversationId}`);
    expect(page).toMatch(/<a class="chip" href="\/command\/files\/[0-9A-Z]{26}\/[0-9A-Z]{26}\.heic" target="_blank">HEIC · 檔案 1：IMG.heic<\/a>/);
    expect(page).toContain('accept="image/jpeg,image/png,image/webp,image/heic,application/pdf"');

    const p = await confirmProposal(db(), env.BUCKET, r.turn.proposals[0].id, { txn_date: "2026-03-15", amount: "96", payee: "Notion", category_code: "6200", attach: "1" }, TODAY);
    const receipt = (await one<{ id: string; r2_key: string; content_type: string; filename: string }>("SELECT id, r2_key, content_type, filename FROM receipts WHERE txn_id = ?", p.result_id))!;
    expect(receipt).toMatchObject({ content_type: "image/heic", filename: "IMG.heic", r2_key: expect.stringMatching(/^receipts\/2026\/[0-9A-Z]{26}\/[0-9A-Z]{26}\.heic$/) });
    expect(new Uint8Array(await (await env.BUCKET.get(receipt.r2_key))!.arrayBuffer())).toEqual(HEIC);
  });
});

describe("confirming a 提案 is one write", () => {
  /** env.BUCKET, except the methods given. */
  const bucketWith = (over: { get?: (key: string) => Promise<R2ObjectBody | null>; put?: (key: string, value: ArrayBuffer, options?: R2PutOptions) => Promise<unknown> }): R2Bucket =>
    new Proxy(env.BUCKET, {
      get(target, key) {
        if (key === "get" && over.get) return over.get;
        if (key === "put" && over.put) return over.put;
        const v: unknown = Reflect.get(target, key);
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
  const form = { txn_date: "2026-03-15", amount: "96", payee: "Notion", category_code: "6200", attach: "1" };
  const proposalStatus = async (id: string) => (await one<{ status: string }>("SELECT status FROM command_proposals WHERE id = ?", id))!.status;
  const ownerPaid = async () => {
    const { agent } = scripted({ steps: [notion()] });
    return (await sendMessage(db(), env.BUCKET, agent, { text: "記 Notion", files: [new File([PDF], "notion.pdf")] }, TODAY)).turn.proposals[0];
  };
  const storedReceipts = async () => (await env.BUCKET.list({ prefix: "receipts/" })).objects.length;

  it("when one 提案 is confirmed twice at once, then one 交易 is recorded and the later confirm is refused", async () => {
    const p = await ownerPaid();
    let other: Promise<unknown> | null = null;
    // The other confirm runs to its end while this one is reading the attachment
    const racing = bucketWith({
      get: async (key) => {
        other ??= confirmProposal(db(), env.BUCKET, p.id, form, TODAY);
        await other;
        return env.BUCKET.get(key);
      },
    });
    await expect(confirmProposal(db(), racing, p.id, form, TODAY)).rejects.toMatchObject({ status: 409, message: "這個提案已經確認過了" });
    expect(await count("transactions")).toBe(1);
    expect(await count("receipts")).toBe(1);
    expect(await storedReceipts()).toBe(1);
    expect(await proposalStatus(p.id)).toBe("confirmed");
  });

  it("when R2 fails while the 收據 is stored, then no 交易 is recorded and the 提案 stays open; confirming again records it once", async () => {
    const p = await ownerPaid();
    const down = bucketWith({ put: async () => { throw new Error("R2 unavailable"); } });
    await expect(confirmProposal(db(), down, p.id, form, TODAY)).rejects.toThrow("R2 unavailable");
    expect(await count("transactions")).toBe(0);
    expect(await proposalStatus(p.id)).toBe("open");

    const done = await confirmProposal(db(), env.BUCKET, p.id, form, TODAY);
    await expect(confirmProposal(db(), env.BUCKET, p.id, form, TODAY)).rejects.toMatchObject({ status: 409 });
    expect(await count("transactions")).toBe(1);
    expect(await count("receipts WHERE txn_id = ?", done.result_id)).toBe(1);
    expect(await proposalStatus(p.id)).toBe("confirmed");
  });

  it("when the 交易 is refused after the 收據 was stored, then the stored file is removed and nothing is recorded", async () => {
    /** Stores the file, then lets `meanwhile` happen before the 交易 is written. */
    const storing = (meanwhile: () => Promise<unknown>) =>
      bucketWith({
        put: async (key, value, options) => {
          const stored = await env.BUCKET.put(key, value, options);
          await meanwhile();
          return stored;
        },
      });
    // The month closes: the write's own checks refuse it
    const a = await ownerPaid();
    await expect(confirmProposal(db(), storing(() => lock("2026-03")), a.id, form, TODAY)).rejects.toMatchObject({ status: 409, message: "2026-03 已關帳，不能新增交易到這個月" });
    expect(await proposalStatus(a.id)).toBe("open");
    await unlockPeriod(db(), "2026-03", "test", TODAY);
    // The owner dismisses the 提案 in another tab: the claim fails and the database aborts the whole commit
    const b = await ownerPaid();
    await expect(confirmProposal(db(), storing(() => dismissProposal(db(), b.id)), b.id, form, TODAY)).rejects.toMatchObject({ status: 409, message: "這個提案已經取消" });
    expect(await proposalStatus(b.id)).toBe("dismissed");
    expect(await count("transactions")).toBe(0);
    expect(await count("receipts")).toBe(0);
    expect(await storedReceipts()).toBe(0);
  });

  it("when a 提案 is confirmed in another tab while it is being dismissed, then the dismiss is a 409 and the confirm stands", async () => {
    const p = await ownerPaid();
    /** The database, where the other tab's confirm lands between the dismiss's read and its write. */
    const racing = new Proxy(db(), {
      get(target, key) {
        if (key === "prepare")
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!sql.includes("status = 'dismissed'")) return stmt;
            return {
              bind: (...values: unknown[]) => ({
                run: async () => {
                  await confirmProposal(db(), env.BUCKET, p.id, form, TODAY);
                  return stmt.bind(...values).run();
                },
              }),
            };
          };
        const v: unknown = Reflect.get(target, key);
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    await expect(dismissProposal(racing, p.id)).rejects.toMatchObject({ status: 409, message: "這個提案已經處理過了" });
    expect(await proposalStatus(p.id)).toBe("confirmed");
    expect(await count("transactions")).toBe(1);
  });

  it("when the month closes after a 改分類 提案, then confirming it is a 調整 that needs a reason, and the card asks for one", async () => {
    const t = await upsertSourceTxn(db(), src({ date: "2026-02-05", amount_cents: -100000 }));
    const { agent } = scripted({ steps: [["propose_category_change", { txn_id: t.id, category_code: "3100", reason: "轉給自己" }]] });
    const r = await sendMessage(db(), env.BUCKET, agent, { text: "x", files: [] }, TODAY);
    const [p] = r.turn.proposals;
    // Proposed while the month was open: an edit
    expect(await html(`/command/${r.conversationId}`)).not.toContain("調整原因");
    await lock("2026-02");

    expect(await html(`/command/${r.conversationId}`)).toContain("調整原因（月份已關帳，會在今天記一對調整）");
    await expect(confirmProposal(db(), env.BUCKET, p.id, { category_code: "3100", reason: "" }, TODAY)).rejects.toThrow("調整原因要填，最多 500 字");
    expect(await proposalStatus(p.id)).toBe("open");
    await confirmProposal(db(), env.BUCKET, p.id, { category_code: "3100", reason: "轉給自己" }, TODAY);
    expect(await count("transactions WHERE adjusts_txn_id = ? AND txn_date = ?", t.id, TODAY)).toBe(2);
    expect(await getTxn(db(), t.id)).toMatchObject({ category_code: "9999" });
    expect(await proposalStatus(p.id)).toBe("confirmed");
  });

  it("when a closed-month 交易 was adjusted on its page, then the AI and a 改分類 提案 start from its 分類 after the 調整", async () => {
    const pl = async () =>
      Object.fromEntries((await buildReport(db(), "2000-01-01", "2099-12-31")).expenses.filter((x) => x.cents !== 0).map((x) => [x.code, x.cents]));
    const t = await upsertSourceTxn(db(), src({ date: "2026-02-05", amount_cents: -4900 }));
    await categorise(t.id, "6200");
    await lock("2026-02");
    const propose = async (code: string) => {
      const { agent } = scripted({ steps: [["propose_category_change", { txn_id: t.id, category_code: code, reason: "記錯了" }]] });
      const r = await sendMessage(db(), env.BUCKET, agent, { text: "x", files: [] }, TODAY);
      return { conversationId: r.conversationId, p: r.turn.proposals[0] };
    };
    // A 提案 made before the page's 調整, which makes the same correction
    const early = await propose("6210");
    expect((await post(`/transactions/${t.id}/adjust`, { category_code: "6210", reason: "記錯了" })).status).toBe(303);
    await expect(confirmProposal(db(), env.BUCKET, early.p.id, { category_code: "6210", reason: "記錯了" }, TODAY)).rejects.toThrow("已經是這個分類了，沒有變更");
    expect(await proposalStatus(early.p.id)).toBe("open");
    expect(await pl()).toEqual({ "6210": 4900 });

    // What the AI reads is the 分類 after the 調整, and a 提案 of it is refused when proposed
    const { tools } = commandTools(db(), { today: TODAY });
    expect((await call(tools, "get_txn", { id: t.id })).category).toBe("6210 AI 服務（已調整；原分類 6200）");
    expect((await call(tools, "search_txns", { q: "" })).rows.find((r: { id: string }) => r.id === t.id).category).toBe("6210 AI 服務（已調整；原分類 6200）");
    expect(await call(tools, "propose_category_change", { txn_id: t.id, category_code: "6210", reason: "x" })).toEqual({ error: "已經是這個分類了" });

    // A 提案 of another 會計科目 starts from 6210, its card says so, and its confirmation chains
    const later = await propose("6990");
    expect(later.p.data).toMatchObject({ from_code: "6210" });
    const card = await html(`/command/${later.conversationId}`);
    expect(card).toContain("目前：6210 AI 服務");
    expect(card).toContain("調整原因（月份已關帳，會在今天記一對調整）");
    await confirmProposal(db(), env.BUCKET, later.p.id, { category_code: "6990", reason: "記錯了" }, TODAY);
    expect(await pl()).toEqual({ "6990": 4900 });
    // The 提案 card made before the 調整 now also shows where the 交易 stands
    expect(await html(`/command/${early.conversationId}`)).toContain("目前：6990 其他費用");
  });
});

describe("a 提案 card says what confirming it would do now", () => {
  const page = (conversationId: string) => html(`/command/${conversationId}`);

  it("a 股東代墊 card stops warning once its month is unlocked, and warns once its month closes", async () => {
    await lock("2026-02");
    const { agent } = scripted({ steps: [notion({ txn_date: "2026-02-10", file: undefined }), notion({ file: undefined })] });
    const r = await sendMessage(db(), env.BUCKET, agent, { text: "x", files: [] }, TODAY);
    const closedFeb = "2026-02 已關帳，不能新增交易到這個月，確認時會失敗；要先解除關帳";
    expect(await page(r.conversationId)).toContain(closedFeb);

    await unlockPeriod(db(), "2026-02", "test", TODAY);
    expect(await page(r.conversationId)).not.toContain("已關帳");

    await lock("2026-03");
    const now = await page(r.conversationId);
    expect(now).toContain("2026-03 已關帳，不能新增交易到這個月，確認時會失敗；要先解除關帳");
    expect(now).not.toContain(closedFeb);
  });

  it("a 股東代墊 is booked only to an expense or asset 會計科目: its confirmation and the 新增交易 form alike refuse another", async () => {
    const { agent } = scripted({ steps: [notion({ file: undefined })] });
    const [p] = (await sendMessage(db(), env.BUCKET, agent, { text: "x", files: [] }, TODAY)).turn.proposals;
    const form = { txn_date: "2026-03-15", amount: "96", payee: "Notion" };
    for (const code of ["3100", "4000", "9999"]) {
      await expect(confirmProposal(db(), env.BUCKET, p.id, { ...form, category_code: code }, TODAY)).rejects.toMatchObject({ status: 400, message: expect.stringContaining("不是費用或資產分類") });
      expect((await post("/transactions", { ...form, account_id: "owner_paid", direction: "out", category_code: code })).status, code).toBe(400);
    }
    expect(await count("transactions")).toBe(0);
    expect((await one<{ status: string }>("SELECT status FROM command_proposals WHERE id = ?", p.id))!.status).toBe("open");
    // 1500 設備 is an asset
    expect((await confirmProposal(db(), env.BUCKET, p.id, { ...form, category_code: "1500" }, TODAY)).status).toBe("confirmed");
  });

  it("a 改分類 card and the AI's note say why the correction is a 調整: the month is closed, or a 調整 already moved the 交易", async () => {
    const t = await upsertSourceTxn(db(), src({ date: "2026-02-05", amount_cents: -4900 }));
    await categorise(t.id, "6200");
    await lock("2026-02");
    const { tools } = commandTools(db(), { today: TODAY });
    expect((await call(tools, "propose_category_change", { txn_id: t.id, category_code: "6210", reason: "x" })).note).toBe("月份已關帳，確認時會用調整分錄。");

    // Adjusted, then its month reopened: still a 調整, but not because of the month
    await correctCategory(db(), t.id, { category_code: "6210", reason: "記錯了" }, { today: TODAY });
    await unlockPeriod(db(), "2026-02", "test", TODAY);
    expect(await call(tools, "propose_category_change", { txn_id: t.id, category_code: "6990", reason: "x" })).toMatchObject({ via: "adjust", note: "這筆交易已經用調整改過分類，確認時會再記一對調整。" });
    const { agent } = scripted({ steps: [["propose_category_change", { txn_id: t.id, category_code: "6990", reason: "記錯了" }]] });
    const r = await sendMessage(db(), env.BUCKET, agent, { text: "x", files: [] }, TODAY);
    const card = await page(r.conversationId);
    expect(card).toContain("調整原因（這筆交易已經用調整改過分類，會在今天再記一對調整）");
    expect(card).not.toContain("月份已關帳");
  });
});

describe("Claude adapter（假的 API 回應）", () => {
  // The request shape every adapter shares (model, fallback, cache) is asserted once, in test/claude.test.ts
  it("回答太長被截斷時，那一輪標成失敗，AI 指令頁提示把問題縮小", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ id: "msg", type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "| 日期 | 金額 |" }], stop_reason: "max_tokens", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }),
    );
    try {
      const agent = aiPorts(envWith(aiKeys)).commandAgent;
      const { turn } = await sendMessage(db(), env.BUCKET, agent, { text: "列出今年每一筆交易", files: [] }, TODAY);
      expect(turn).toMatchObject({ status: "failed", error: "AI 的回答太長被截斷了，請把問題縮小" });
      expect(await html(`/command/turns/${turn.id}`)).toContain("AI 的回答太長被截斷了，請把問題縮小");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("工具迴圈：請求帶工具；保存的訊息只放檔案 key，下一輪原樣送回、送出前換回內容", async () => {
    const bodies: { messages: unknown[]; [k: string]: unknown }[] = [];
    const reply = (content: unknown[], stop_reason: string) =>
      new Response(JSON.stringify({ id: "msg", type: "message", role: "assistant", model: "claude-opus-5-5", content, stop_reason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }), { headers: { "content-type": "application/json" } });
    const replies = [
      reply([{ type: "thinking", thinking: "", signature: "sig" }, { type: "tool_use", id: "tu1", name: "list_accounts", input: {} }], "tool_use"),
      reply([{ type: "text", text: "你有 3 個帳戶" }], "end_turn"),
      reply([{ type: "text", text: "還是 3 個" }], "end_turn"),
    ];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string));
      return replies.shift()!;
    });
    try {
      const agent = aiPorts(envWith(aiKeys)).commandAgent;
      const { tools } = commandTools(db(), { today: TODAY });
      const loadFile = async () => "JVBERg==";
      const file = { index: 1, name: "a.pdf", type: "application/pdf", size: 8, key: "command-uploads/X/Y.pdf" };
      const first = await agent({ provider: "claude", system: "SYS", history: [], text: "有幾個帳戶", files: [file], tools, loadFile });
      expect(first.answer).toBe("你有 3 個帳戶");
      expect((bodies[0].tools as { name: string }[]).map((t) => t.name)).toEqual(tools.map((t) => t.name));
      expect(JSON.stringify(bodies[0].messages)).toContain('"type":"document"');
      expect(JSON.stringify(bodies[1].messages)).toContain('"tool_use_id":"tu1"');
      // 保存的訊息：檔案只有 key，思考區塊原封不動
      const saved = JSON.stringify(first.messages);
      expect(saved).toContain('"type":"command_file","key":"command-uploads/X/Y.pdf"');
      expect(saved).not.toContain("JVBERg==");
      expect(saved).toContain('"signature":"sig"');

      // 下一輪：前面的訊息和上一輪送出的一模一樣（只往後加），最後是新的問題
      expect((await agent({ provider: "claude", system: "SYS", history: JSON.parse(saved), text: "再一次", files: [], tools, loadFile })).answer).toBe("還是 3 個");
      const third = bodies[2].messages;
      expect(JSON.stringify(third.slice(0, 3))).toBe(JSON.stringify(bodies[1].messages));
      expect(third[3]).toEqual({ role: "assistant", content: [{ type: "text", text: "你有 3 個帳戶" }] });
      expect(JSON.stringify(third[4])).toContain("再一次");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("each file is sent as what Claude can read: a PDF as a document, a picture as an image, a HEIC as its name only", async () => {
    let sent: { messages: { content: { type: string; source?: { media_type: string } }[] }[] } | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent = JSON.parse(init.body as string);
      const content = [{ type: "text", text: "好" }];
      return new Response(JSON.stringify({ id: "msg", type: "message", role: "assistant", model: "claude-opus-5-5", content, stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }), { headers: { "content-type": "application/json" } });
    });
    try {
      const agent = aiPorts(envWith(aiKeys)).commandAgent;
      const files = [
        { index: 1, name: "a.pdf", type: "application/pdf", size: 8, key: "command-uploads/X/A.pdf" },
        { index: 2, name: "IMG.heic", type: "image/heic", size: 8, key: "command-uploads/X/B.heic" },
        { index: 3, name: "b.png", type: "image/png", size: 8, key: "command-uploads/X/C.png" },
      ];
      await agent({ provider: "claude", system: "SYS", history: [], text: "記帳", files, tools: commandTools(db(), { today: TODAY, files: conversationFiles(files) }).tools, loadFile: async () => "AAAA" });
      expect(sent!.messages[0].content.map((b) => (b.source ? `${b.type} ${b.source.media_type}` : b.type))).toEqual([
        "text", "document application/pdf", "text", "text", "image image/png", "text",
      ]);
      expect(JSON.stringify(sent!.messages[0])).toContain("檔案 2：IMG.heic");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
