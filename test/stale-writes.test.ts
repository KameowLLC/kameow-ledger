// Writes decided on a state that changed before they landed: the owner's edits, 確認全部有把握的 and every
// 提案's confirmation hold the state they were decided on, so a stale one writes nothing, no audit entry either, and
// says so; a 提案 is claimed only when its write changed a row.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { alertOpen, eventHappened, resolveAlertById } from "../src/alerts";
import { updateCategory, type Category } from "../src/categories";
import { confirmProposal, getProposal } from "../src/command/proposals";
import { addCustomDeadline, completeDeadline, getDeadline } from "../src/deadlines";
import { DEFAULT_SETTINGS, getSettings, saveSettings } from "../src/settings";
import { confirmSure, reviewQueue, reviewTxn, sureItems } from "../src/ledger/review";
import { confirmTxn, createManualTxn, getTxn, updateTxnByUser, updateTxnNote, upsertSourceTxn, voidManualTxn, type Txn } from "../src/ledger/write";
import { NO_CONDITIONS } from "../src/rule-conditions";
import { getRule, mapGlCode, removeRule, ruleForm, saveRule, setRuleActive, type RuleInput } from "../src/rules";
import { categorise, count, db, freshDb, one, racing, scripted, sendMessage, setSetting, src } from "./helpers";

beforeEach(freshDb);

const TODAY = "2026-03-20";

/** `meanwhile` lands after the write read the row and before its batch. */
const beforeWrite = (meanwhile: () => Promise<unknown>) => racing({ batch: true }, meanwhile);

const txn = async (id: string) => (await getTxn(db(), id))!;
const audits = (entity: string, id: string) => count("audit_log WHERE entity = ? AND entity_id = ?", entity, id);

/** A 交易 a sync brought and the AI filed under 6200, waiting in 待確認. */
async function waiting(over: Parameters<typeof src>[0] = {}): Promise<Txn> {
  const t = await upsertSourceTxn(db(), src({ payee_raw: "Example Host", amount_cents: -2400, ...over }));
  await categorise(t.id, "6200", { review: "needs_review", confidence: 0.6 });
  return txn(t.id);
}

describe("the owner's writes hold the state they were decided on", () => {
  it("an edit of a 交易 changed meanwhile writes nothing, leaves no audit entry, and says so", async () => {
    const t = await waiting();
    const n = await audits("transaction", t.id);
    const stale = beforeWrite(() => updateTxnByUser(db(), t.id, { category_code: "6210" }));
    await expect(updateTxnByUser(stale, t.id, { category_code: "6990" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("剛剛有變動") });
    expect(await txn(t.id)).toMatchObject({ category_code: "6210", review_status: "confirmed" });
    expect(await audits("transaction", t.id)).toBe(n + 1);
  });

  it("a confirm of a 交易 the AI filed otherwise meanwhile does not confirm the 分類 the owner never saw", async () => {
    const t = await waiting();
    const n = await audits("transaction", t.id);
    const stale = beforeWrite(() => categorise(t.id, "6210", { review: "needs_review", confidence: 0.7 }));
    await expect(confirmTxn(stale, t.id)).rejects.toMatchObject({ status: 409 });
    expect(await txn(t.id)).toMatchObject({ category_code: "6210", review_status: "needs_review" });
    expect(await audits("transaction", t.id)).toBe(n + 1);
  });

  it("a payee the sync changed meanwhile is held too: the 規則 a card makes is for the payee it showed", async () => {
    const source = src({ payee_raw: "Example Host", amount_cents: -2400 });
    const { id } = await upsertSourceTxn(db(), source);
    await categorise(id, "6200", { review: "needs_review", confidence: 0.6 });
    const stale = beforeWrite(() => upsertSourceTxn(db(), { ...source, payee_raw: "Another Payee" }));
    await expect(reviewTxn(stale, id, { make_rule: true })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("這筆交易剛剛有變動") });
    expect(await txn(id)).toMatchObject({ payee_raw: "Another Payee", review_status: "needs_review" });
    expect(await count("rules")).toBe(0);
  });

  it("a 規則 edited meanwhile is not deleted", async () => {
    const rule: RuleInput = { ...NO_CONDITIONS, payee_type: "equals", payee_value: "EXAMPLE HOST", priority: 100, category_code: "6200", auto_confirm: 1 };
    const id = await saveRule(db(), rule);
    const stale = beforeWrite(() => saveRule(db(), { ...rule, category_code: "6210" }, id));
    await expect(removeRule(stale, id)).rejects.toMatchObject({ status: 409, message: "這條規則剛剛有變動，沒有寫入，請重新整理再看一次" });
    expect(await getRule(db(), id)).toMatchObject({ category_code: "6210" });
    expect(await count("audit_log WHERE entity = 'rule' AND action = 'delete'")).toBe(0);
  });

  it("a 警示 that says something new meanwhile stays open", async () => {
    const t = await waiting();
    await eventHappened(db(), "locked_change", t.id, "金額 $24.00 → $30.00");
    const id = (await one<{ id: string }>("SELECT id FROM alerts"))!.id;
    const stale = beforeWrite(() => eventHappened(db(), "locked_change", t.id, "金額 $24.00 → $3,000.00"));
    expect(await resolveAlertById(stale, id)).toBe(false);
    expect(await alertOpen(db(), "locked_change", t.id)).toBe(true);
    expect(await audits("alert", id)).toBe(0);
  });

  it("a 備註 changed meanwhile is not written over", async () => {
    const t = await waiting();
    const stale = beforeWrite(() => updateTxnNote(db(), t.id, "另一個分頁寫的"));
    await expect(updateTxnNote(stale, t.id, "這裡寫的")).rejects.toMatchObject({ status: 409 });
    expect((await txn(t.id)).note).toBe("另一個分頁寫的");
    expect(await count("audit_log WHERE entity = 'transaction' AND entity_id = ? AND after_json LIKE '%這裡寫的%'", t.id)).toBe(0);
  });

  it("a 手動交易 voided meanwhile is not voided twice", async () => {
    const m = await createManualTxn(db(), { account_id: "owner_paid", txn_date: "2026-03-05", amount_cents: -4200, payee: "Example Paper Co", category_code: "6200" }, TODAY);
    const stale = beforeWrite(() => voidManualTxn(db(), m.id));
    await expect(voidManualTxn(stale, m.id)).rejects.toMatchObject({ status: 409 });
    expect(await count("audit_log WHERE entity = 'transaction' AND entity_id = ? AND action = 'void'", m.id)).toBe(1);
  });

  it("設定 saved in another tab meanwhile are not written over", async () => {
    const stale = beforeWrite(() => saveSettings(db(), { theme: "dark", company_name: "Example LLC" }, { today: TODAY }));
    await expect(saveSettings(stale, { theme: "light" }, { today: TODAY })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("設定剛剛有變動") });
    expect(await getSettings(db())).toMatchObject({ theme: "dark", company_name: "Example LLC" });
    expect(await audits("settings", "settings")).toBe(1);
  });

  describe("確認全部有把握的", () => {
    /** Two 有把握 cards: the owner confirmed the payee under 6200 once (確認筆數 1), and the AI is sure of both. */
    async function sure(): Promise<{ a: Txn; sent: string }> {
      await setSetting(db(), "ai_trust_min_confirmed", 1);
      const old = await upsertSourceTxn(db(), src({ payee_raw: "Example Host", amount_cents: -2400, date: "2026-03-01" }));
      await categorise(old.id, "6200");
      const a = await upsertSourceTxn(db(), src({ payee_raw: "Example Host", amount_cents: -2400, date: "2026-03-10" }));
      await categorise(a.id, "6200", { review: "needs_review", confidence: 0.95 });
      const s = { ...DEFAULT_SETTINGS, ai_trust_min_confirmed: 1 };
      const sent = sureItems((await reviewQueue(db(), { sort: "new" }, s)).rows);
      expect(JSON.parse(sent)).toMatchObject([{ id: a.id, category_code: "6200", amount_cents: -2400, payee: "Example Host" }]);
      return { a: await txn(a.id), sent };
    }

    it("a card the owner filed otherwise after its write read it is skipped, not filed back", async () => {
      const { a, sent } = await sure();
      const n = await audits("transaction", a.id);
      const stale = beforeWrite(() => updateTxnByUser(db(), a.id, { category_code: "6210" }));
      expect(await confirmSure(stale, sent, { ...DEFAULT_SETTINGS, ai_trust_min_confirmed: 1 })).toEqual({ confirmed: 0, skipped: 1 });
      expect(await txn(a.id)).toMatchObject({ category_code: "6210", review_status: "confirmed" });
      expect(await audits("transaction", a.id)).toBe(n + 1);
    });

    it("a card the AI filed otherwise between the check that it is 有把握 and the write is skipped, not filed back", async () => {
      const { a, sent } = await sure();
      const n = await audits("transaction", a.id);
      // Lands when the write reads the 交易, after confirmSure judged the card
      const stale = racing({ read: (sql) => sql.includes("FROM transactions t WHERE t.id = ?") }, () => categorise(a.id, "6210", { review: "needs_review", confidence: 0.5 }));
      expect(await confirmSure(stale, sent, { ...DEFAULT_SETTINGS, ai_trust_min_confirmed: 1 })).toEqual({ confirmed: 0, skipped: 1 });
      expect(await txn(a.id)).toMatchObject({ category_code: "6210", review_status: "needs_review" });
      expect(await audits("transaction", a.id)).toBe(n + 1);
    });
  });
});

/** The 提案 one answer of a scripted AI makes, stored as the AI 指令 stores them. */
async function proposed(...steps: [string, unknown][]) {
  const r = await sendMessage(db(), env.BUCKET, scripted({ steps }).agent, { text: "x", files: [] }, TODAY);
  return r.turn.proposals;
}
const status = async (id: string) => (await getProposal(db(), id))!.status;

describe("a 提案 is claimed only when its write changed a row", () => {
  it("提醒事項: completed on its page while the 提案 is confirmed, the 提案 stays open", async () => {
    const id = await addCustomDeadline(db(), { title: "網域續約", due_date: "2026-05-01", repeat_months: 0, category: "renewal", note: "" }, TODAY);
    const [p] = await proposed(["propose_reminder_change", { id, action: "complete" }]);
    const stale = beforeWrite(() => completeDeadline(db(), id, TODAY));
    await expect(confirmProposal(stale, env.BUCKET, p.id, {}, TODAY)).rejects.toMatchObject({ status: 409 });
    expect(await status(p.id)).toBe("open");
    expect((await getDeadline(db(), id))!.done_at).not.toBeNull();
    expect(await count("audit_log WHERE entity = 'deadline' AND entity_id = ? AND action = 'complete'", id)).toBe(1);
  });

  it("提醒事項: completed after the card was judged fresh and before its write read it, the 提案 stays open", async () => {
    const id = await addCustomDeadline(db(), { title: "網域續約", due_date: "2026-05-01", repeat_months: 0, category: "renewal", note: "" }, TODAY);
    const [p] = await proposed(["propose_reminder_change", { id, action: "complete" }]);
    // The second read of the 提醒事項 is the write's: the first is confirmProposal's look at the card
    let reads = 0;
    const stale = racing({ read: (sql) => sql.includes("FROM deadlines WHERE id = ?") && ++reads === 2 }, () => completeDeadline(db(), id, TODAY));
    await expect(confirmProposal(stale, env.BUCKET, p.id, {}, TODAY)).rejects.toMatchObject({ status: 409, message: "已經完成了，沒有變更" });
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(await status(p.id)).toBe("open");
  });

  it("確認交易: filed otherwise meanwhile, nothing is confirmed and the 提案 stays open", async () => {
    const t = await waiting();
    const [p] = await proposed(["propose_txn_change", { txn_id: t.id, action: "confirm" }]);
    const stale = beforeWrite(() => categorise(t.id, "6210", { review: "needs_review", confidence: 0.7 }));
    await expect(confirmProposal(stale, env.BUCKET, p.id, { category_code: "6200" }, TODAY)).rejects.toMatchObject({ status: 409 });
    expect(await status(p.id)).toBe("open");
    expect(await txn(t.id)).toMatchObject({ category_code: "6210", review_status: "needs_review" });
  });

  it("改備註: a 備註 written meanwhile is kept and the 提案 stays open", async () => {
    const t = await waiting();
    const [p] = await proposed(["propose_txn_change", { txn_id: t.id, action: "edit", note: "年費" }]);
    const stale = beforeWrite(() => updateTxnNote(db(), t.id, "月費"));
    await expect(confirmProposal(stale, env.BUCKET, p.id, { note: "年費" }, TODAY)).rejects.toMatchObject({ status: 409 });
    expect(await status(p.id)).toBe("open");
    expect((await txn(t.id)).note).toBe("月費");
  });

  it("改分類: filed by the owner meanwhile, the 提案 does not write over it and stays open", async () => {
    const t = await waiting();
    const [p] = await proposed(["propose_category_change", { txn_id: t.id, category_code: "6210", reason: "x" }]);
    const stale = beforeWrite(() => updateTxnByUser(db(), t.id, { category_code: "6990" }));
    await expect(confirmProposal(stale, env.BUCKET, p.id, { category_code: "6210", reason: "x" }, TODAY)).rejects.toMatchObject({ status: 409 });
    expect(await status(p.id)).toBe("open");
    expect((await txn(t.id)).category_code).toBe("6990");
  });

  it("改會計科目: edited on its page meanwhile, the 提案 does not write over it and stays open", async () => {
    const [p] = await proposed(["propose_coa_edit", { code: "6120", name: "客戶餐費" }]);
    const c = (await one<Category>("SELECT * FROM categories WHERE code = '6120'"))!;
    const edit = { name: c.name, description: c.description, irs_ref: c.irs_ref, always_review: !!c.always_review, active: !!c.active, sort_order: c.sort_order };
    const stale = beforeWrite(() => updateCategory(db(), "6120", { ...edit, name: "招待客戶" }));
    const form = { name: "客戶餐費", description: c.description, irs_ref: c.irs_ref ?? "", sort_order: String(c.sort_order), active: c.active ? "1" : "", always_review: c.always_review ? "1" : "" };
    await expect(confirmProposal(stale, env.BUCKET, p.id, form, TODAY)).rejects.toMatchObject({ status: 409 });
    expect(await status(p.id)).toBe("open");
    expect((await one<Category>("SELECT * FROM categories WHERE code = '6120'"))!.name).toBe("招待客戶");
    expect(await count("audit_log WHERE entity = 'category' AND entity_id = '6120'")).toBe(1);
  });

  const GITHUB: RuleInput = { ...NO_CONDITIONS, priority: 100, payee_type: "equals", payee_value: "GITHUB", category_code: "6200", auto_confirm: 1 };

  it("改規則: edited on its page meanwhile, the 提案 does not write over it and stays open", async () => {
    const id = await saveRule(db(), GITHUB);
    const [p] = await proposed(["propose_rule_edit", { id, category_code: "6210" }]);
    const stale = beforeWrite(() => saveRule(db(), { ...GITHUB, category_code: "6990" }, id));
    await expect(confirmProposal(stale, env.BUCKET, p.id, ruleForm({ ...GITHUB, category_code: "6210" }), TODAY)).rejects.toMatchObject({ status: 409 });
    expect(await status(p.id)).toBe("open");
    expect((await getRule(db(), id))!.category_code).toBe("6990");
    expect(await count("audit_log WHERE entity = 'rule' AND entity_id = ?", id)).toBe(2);
  });

  it("停用規則: turned off on its page meanwhile, nothing is written twice and the 提案 stays open", async () => {
    const id = await saveRule(db(), GITHUB);
    const [p] = await proposed(["propose_rule_switch", { id, active: false }]);
    const stale = beforeWrite(() => setRuleActive(db(), id, false));
    await expect(confirmProposal(stale, env.BUCKET, p.id, {}, TODAY)).rejects.toMatchObject({ status: 409 });
    expect(await status(p.id)).toBe("open");
    expect(await count("audit_log WHERE entity = 'rule' AND entity_id = ? AND action = 'deactivate'", id)).toBe(1);
  });

  it("GL code 對照: mapped otherwise meanwhile, the 提案 does not write over it and stays open", async () => {
    await upsertSourceTxn(db(), src({ payee_raw: "Example Office Store", raw_json: JSON.stringify({ kind: "outgoingPayment", generalLedgerCodeName: "500 - Office" }) }));
    await mapGlCode(db(), "500 - Office", "6200");
    const [p] = await proposed(["propose_gl_mapping", { gl_code: "500 - Office", category_code: "6060" }]);
    const stale = beforeWrite(() => mapGlCode(db(), "500 - Office", "6990"));
    await expect(confirmProposal(stale, env.BUCKET, p.id, { category_code: "6060" }, TODAY)).rejects.toMatchObject({ status: 409 });
    expect(await status(p.id)).toBe("open");
    expect((await one<{ category_code: string }>("SELECT category_code FROM rules WHERE gl_code = '500 - Office'"))!.category_code).toBe("6990");
  });
});
