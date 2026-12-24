import { beforeEach, describe, expect, it } from "vitest";
import { classifyDeterministic, classifyQueueWithAI, finalReview, loadContext, reapplyRules, reclassifyWithAI, type AiClassifier } from "../src/classify/engine";
import { mercuryAiDetails, type ClassifierItem } from "../src/ai-view";
import { NO_CONDITIONS, type Matchable } from "../src/rule-conditions";
import { activeRules, saveRule, type Rule } from "../src/rules";
import { mercuryFacts } from "../src/sync/mercury-facts";
import { recordMercuryTxn, syncMercury } from "../src/sync/mercury";
import { memoryMercury, type MercuryTxn, type TreasuryTxn } from "../src/sync/mercury-source";
import { auditHistory, changeLines } from "../src/lib/audit";
import { buildSystemPrompt } from "../src/ai/classifier";
import { applyClassification, confirmTxn, correctCategory, getTxn, sourceTxnsByExternalId, updateTxnByUser, upsertSourceTxn } from "../src/ledger/write";
import { DEFAULT_SETTINGS } from "../src/settings";
import { openAlerts } from "../src/alerts";
import { categorise, count, countedDb, db, freshDb, lock, one, setSetting, src } from "./helpers";

beforeEach(freshDb);

const rule = (over: Partial<Rule>): Rule => ({
  ...NO_CONDITIONS, id: "r1", priority: 100, payee_type: "equals", payee_value: "GITHUB", category_code: "6200", auto_confirm: 1, active: 1, hit_count: 0, created_at: "2026-01-01", ...over,
});
/** The GITHUB → 6200 規則, saved the way the 規則 page saves one. Returns its id. */
const addRule = () => saveRule(db(), { ...NO_CONDITIONS, priority: 100, payee_type: "equals", payee_value: "GITHUB", category_code: "6200", auto_confirm: 1 });
/**
 * A 規則 written straight to the table, without saveRule's checks or re-applying the 規則s: a race test needs it to
 * land mid-run, and a matching test may hold settings saveRule refuses.
 */
const insertRule = (r: Rule) =>
  db().prepare("INSERT INTO rules (id, priority, payee_type, payee_value, desc_type, desc_value, counterparty_id, gl_code, txn_kind, card_id, direction, amount_min_cents, amount_max_cents, category_code, auto_confirm, active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(r.id, r.priority, r.payee_type, r.payee_value, r.desc_type, r.desc_value, r.counterparty_id, r.gl_code, r.txn_kind, r.card_id, r.direction, r.amount_min_cents, r.amount_max_cents, r.category_code, r.auto_confirm, r.active, r.created_at).run();

describe("規則", () => {
  const txn = { payee_norm: "GITHUB", description: "GITHUB.COM SUBSCRIPTION", amount_cents: -4900 };
  /** Whether a 規則 with these settings, alone in the table, applies to t, through the 規則 as 分類 loads them. */
  const applies = async (over: Partial<Rule>, t: Matchable = txn) => {
    await db().prepare("DELETE FROM rules").run();
    await insertRule(rule(over));
    return (await activeRules(db())).ruleFor(t) !== null;
  };

  it("完全相同和包含", async () => {
    expect(await applies({})).toBe(true);
    expect(await applies({ payee_value: "GIT" })).toBe(false);
    expect(await applies({ payee_type: "contains", payee_value: "git" })).toBe(true);
    expect(await applies({ payee_type: null, payee_value: null, desc_type: "contains", desc_value: "SUBSCRIPTION" })).toBe(true);
  });

  it("多個條件全部符合才套用：對象、描述、GL code、交易類型、Mercury 對象、卡片", async () => {
    const raw = JSON.stringify({ kind: "debitCardTransaction", cardId: "card-1", counterpartyId: "cp-1", generalLedgerCodeName: null, glAllocations: [{ glCodeName: "6200 - Software", amount: 49 }] });
    const t = { ...txn, raw_json: raw };
    const only = { payee_type: null, payee_value: null } as const;
    expect(await applies({ ...only, gl_code: "6200 - software" }, t)).toBe(true); // 不分大小寫
    expect(await applies({ ...only, gl_code: "500 - Office Supplies" }, t)).toBe(false);
    expect(await applies({ ...only, txn_kind: "debitCardTransaction", card_id: "card-1", counterparty_id: "cp-1" }, t)).toBe(true);
    expect(await applies({ ...only, txn_kind: "wireFee" }, t)).toBe(false);
    expect(await applies({ ...only, card_id: "card-2" }, t)).toBe(false);
    // 對象符合但卡片不符：不套用
    expect(await applies({ card_id: "card-2" }, t)).toBe(false);
    expect(await applies({ card_id: "card-1", desc_type: "contains", desc_value: "GITHUB.COM" }, t)).toBe(true);
    // 沒有 Mercury 資料的交易（手動新增）不會被 Mercury 條件誤套
    expect(await applies({ ...only, gl_code: "6200 - Software" }, txn)).toBe(false);
    // 完全沒有條件的規則不套用任何交易
    expect(await applies({ ...only }, t)).toBe(false);
    // Treasury 交易的類型在 type
    expect(mercuryFacts(JSON.stringify({ type: "dividend" }))).toMatchObject({ kind: "dividend", isTreasury: true });
    expect(mercuryFacts("not json")).toMatchObject({ kind: null, cardId: null, glCodes: [] });
  });

  it("方向和金額範圍", async () => {
    expect(await applies({ direction: "in" })).toBe(false);
    expect(await applies({ direction: "out" })).toBe(true);
    expect(await applies({ amount_min_cents: 5000 })).toBe(false);
    expect(await applies({ amount_min_cents: 4900, amount_max_cents: 4900 })).toBe(true);
    expect(await applies({ amount_max_cents: 4899 })).toBe(false);
  });

  it("優先順序：數字小的先比對，一樣時先建立的先；停用的不比對", async () => {
    // Written in the opposite order to the one they are matched in
    await insertRule(rule({ id: "late", priority: 10, created_at: "2026-02-01" }));
    await insertRule(rule({ id: "b", priority: 20 }));
    await insertRule(rule({ id: "early", priority: 10, created_at: "2026-01-15" }));
    await insertRule(rule({ id: "off", priority: 1, active: 0 }));
    expect((await activeRules(db())).ruleFor(txn)!.id).toBe("early");
  });

  it("入帳時命中規則：寫入分類、直接確認、命中次數加 1", async () => {
    const id = await addRule();
    const a = await upsertSourceTxn(db(), src());
    expect(await classifyDeterministic(db(), a.id, await loadContext(db()))).toBe(true);
    const row = (await getTxn(db(), a.id))!;
    expect([row.category_code, row.review_status, row.classified_by]).toEqual(["6200", "confirmed", `rule:${id}`]);
    expect(await count("rules WHERE hit_count = 1")).toBe(1);
    // 自動分類也留操作紀錄
    const [h] = await auditHistory(db(), "transaction", a.id);
    expect([h.actor, h.action, JSON.parse(h.after_json!)]).toEqual(["system", "classify", { category_code: "6200", review_status: "confirmed", by: `rule:${id}` }]);
    expect(JSON.parse(h.before_json!)).toEqual({ category_code: "9999", review_status: "needs_review" });
  });

  it("外部交易寫入時：第一次入帳就套規則；pending 先不分類，入帳時才分類", async () => {
    const id = await addRule();
    const ctx = await loadContext(db());
    const existing = async (id: string) => (await sourceTxnsByExternalId(db(), "mercury", [id])).get(id) ?? null;
    const p = await recordMercuryTxn(db(), src({ status: "pending", external_id: "x1" }), null, ctx);
    expect((await getTxn(db(), p.id!))!.category_code).toBe("9999");
    const r = await recordMercuryTxn(db(), src({ status: "posted", external_id: "x1" }), await existing("x1"), ctx);
    expect(r).toMatchObject({ id: p.id, becamePosted: true });
    expect((await getTxn(db(), p.id!))!.classified_by).toBe(`rule:${id}`);
    // 固定對應優先
    const f = await recordMercuryTxn(db(), src({ external_id: "x2", raw_json: JSON.stringify({ kind: "internalTransfer" }) }), null, ctx);
    expect((await getTxn(db(), f.id!))!.category_code).toBe("8000");
  });

  it("固定對應優先於規則，而且不會直接標成已確認", async () => {
    await addRule();
    const a = await upsertSourceTxn(db(), src({ raw_json: JSON.stringify({ kind: "internalTransfer" }) }));
    await classifyDeterministic(db(), a.id, await loadContext(db()));
    const row = (await getTxn(db(), a.id))!;
    expect([row.category_code, row.review_status, row.classified_by]).toEqual(["8000", "auto", "fixed"]);
  });

  it("新規則只套用到還在待確認的交易，不動你確認過的", async () => {
    const a = await upsertSourceTxn(db(), src());
    const b = await upsertSourceTxn(db(), src());
    await updateTxnByUser(db(), b.id, { category_code: "6210" });
    await addRule(); // saving re-applies the 規則s
    expect((await getTxn(db(), a.id))!.category_code).toBe("6200");
    expect((await getTxn(db(), b.id))!.category_code).toBe("6210");
    expect(await reapplyRules(db())).toBe(0);
  });
});

describe("固定對應 and 規則: a 交易's 分類 does not depend on when a 規則 was saved", () => {
  /** Mercury in memory: the checking account A1 and Treasury T1, listing these 交易 (Treasury's newest first) */
  const mercury = (bank: MercuryTxn[], treasury: TreasuryTxn[] = []) => memoryMercury({
    accounts: [{ id: "A1", name: "Example Checking", status: "active", type: "mercury", kind: "checking", createdAt: "2025-06-01T12:00:00Z", currentBalance: 0, availableBalance: 0 }],
    treasury: [{ id: "T1", status: "active", createdAt: "2025-08-01T12:00:00Z", currentBalance: 0, availableBalance: 0 }],
    txns: bank,
    treasuryTxns: treasury,
  });
  /** A sync that reads each account from its opening (the clock has moved past these 交易 since the last sync) */
  const sync = async (bank: MercuryTxn[], treasury: TreasuryTxn[] = []) => {
    await db().prepare("UPDATE money_accounts SET last_synced_at = NULL").run();
    return syncMercury(db(), mercury(bank, treasury), "2026-03-20");
  };
  const tsy = (id: string, type: string, canonicalDay: string): TreasuryTxn => ({ id, type, accountId: "T1", description: "Example fund", amount: 2, balance: 2, canonicalDay });
  const bank = (id: string, over: Partial<MercuryTxn>): MercuryTxn => ({ id, accountId: "A1", amount: -49, status: "sent", kind: "debitCardTransaction", createdAt: "2026-03-10T18:00:00Z", postedAt: "2026-03-10T18:00:00Z", counterpartyName: "GitHub", ...over });
  const filed = (externalId: string) => one("SELECT category_code, classified_by, review_status FROM transactions WHERE external_id = ?", externalId);
  const kindRule = (txn_kind: string, category_code: string) => saveRule(db(), { ...NO_CONDITIONS, priority: 100, txn_kind, category_code, auto_confirm: 0 });
  const classifyEntries = (externalId: string) => count("audit_log WHERE action = 'classify' AND entity_id = (SELECT id FROM transactions WHERE external_id = ?)", externalId);

  it("when a 規則 matches a Treasury type with no 固定對應, then it files the 交易 whether it was saved before or after the 交易 arrived", async () => {
    await sync([], [tsy("before", "mutualFundTradePosted", "2026-03-02")]);
    const id = await kindRule("mutualFundTradePosted", "4900");
    await sync([], [tsy("after", "mutualFundTradePosted", "2026-03-05"), tsy("before", "mutualFundTradePosted", "2026-03-02")]);
    const byRule = { category_code: "4900", classified_by: `rule:${id}`, review_status: "auto" };
    expect(await filed("treasury:before")).toEqual(byRule);
    expect(await filed("treasury:after")).toEqual(byRule);
    expect(await one("SELECT hit_count FROM rules WHERE id = ?", id)).toEqual({ hit_count: 2 });
  });

  /** Runs the AI's queue with a fake AI that files everything under `code`; returns the external ids it was sent. */
  const queue = async (code = "4950") => {
    const sent: string[] = [];
    await classifyQueueWithAI(db(), async (items) => {
      for (const i of items) sent.push((await one<{ external_id: string }>("SELECT external_id FROM transactions WHERE id = ?", i.id))!.external_id);
      return { model: "m", results: items.map((i) => ({ id: i.id, category_code: code, confidence: 0.9, reason: "Example reason" })) };
    });
    return sent;
  };

  it("when no 規則 matches a Treasury type with no 固定對應, then it joins the AI's queue like any 待分類 交易, and the AI's answer waits in 待確認", async () => {
    await kindRule("mutualFundTradePosted", "4900");
    await sync([], [tsy("matured", "maturityPosted", "2026-03-02")]);
    expect(await filed("treasury:matured")).toEqual({ category_code: "9999", classified_by: null, review_status: "needs_review" });
    expect(await queue()).toEqual(["treasury:matured"]);
    expect(await filed("treasury:matured")).toEqual({ category_code: "4950", classified_by: "ai:m", review_status: "needs_review" });
  });

  it("when a Treasury type has a 固定對應 or a 規則, then the AI's queue never gets it: 固定對應 first, then 規則, then the AI", async () => {
    const id = await kindRule("mutualFundTradePosted", "4900");
    await kindRule("interestPosted", "4950"); // a 固定對應 (4900) wins over it
    await sync([], [tsy("trade", "mutualFundTradePosted", "2026-03-02"), tsy("interest", "interestPosted", "2026-03-03"), tsy("reversal", "reversalPosted", "2026-03-04")]);
    expect(await queue("6990")).toEqual(["treasury:reversal"]);
    expect(await filed("treasury:trade")).toEqual({ category_code: "4900", classified_by: `rule:${id}`, review_status: "auto" });
    expect(await filed("treasury:interest")).toEqual({ category_code: "4900", classified_by: "fixed", review_status: "auto" });
    // A 規則 saved after the AI answered files it, as on any 交易 waiting in 待確認
    const later = await kindRule("reversalPosted", "4900");
    expect(await filed("treasury:reversal")).toEqual({ category_code: "4900", classified_by: `rule:${later}`, review_status: "auto" });
  });

  /**
   * A Treasury 交易 as an earlier version stored one whose type has no 固定對應 and no 規則: on 待分類, marked "fixed",
   * which kept it out of the AI's queue. Written through src/ledger/write.ts as that version did.
   */
  const heldAsFixed = async (externalId: string, type: string, day: string) => {
    await sync([], [tsy(externalId, type, day)]);
    const t = (await sourceTxnsByExternalId(db(), "mercury", [`treasury:${externalId}`])).get(`treasury:${externalId}`)!;
    expect(await applyClassification(db(), t, { code: "9999", review: "needs_review", by: "fixed" })).toBe(true);
    return t.id;
  };

  it("when an earlier version held a Treasury 交易 on 待分類 as fixed, then the next queue run hands it to the AI, and 紀錄 says so", async () => {
    const id = await heldAsFixed("held", "maturityPosted", "2026-03-02");
    expect(await queue()).toEqual(["treasury:held"]);
    expect(await filed("treasury:held")).toEqual({ category_code: "4950", classified_by: "ai:m", review_status: "needs_review" });
    const [ai, released] = await auditHistory(db(), "transaction", id);
    expect([ai.actor, ai.action]).toEqual(["ai", "classify"]);
    expect([released.actor, released.action]).toEqual(["system", "classify"]);
    expect(changeLines(released)).toEqual(["原因：Treasury 的這個類型沒有固定對應，改送 AI 建議分類", "分類依據：固定對應 → （空）"]);
  });

  it("when such a held 交易 now matches a 規則, then the 規則 files it and the AI does not get it; one in a closed month is left as it is", async () => {
    const matched = await heldAsFixed("matched", "maturityPosted", "2026-03-02");
    // Saved without re-applying the 規則s, so it is still there to match when the queue runs
    await insertRule(rule({ id: "r-maturity", payee_type: null, payee_value: null, txn_kind: "maturityPosted", category_code: "4900", auto_confirm: 0 }));
    const closed = await heldAsFixed("closed", "reversalPosted", "2026-02-02");
    await lock("2026-02");
    expect(await queue()).toEqual([]);
    expect(await getTxn(db(), matched)).toMatchObject({ category_code: "4900", classified_by: "rule:r-maturity", review_status: "auto" });
    expect(await getTxn(db(), closed)).toMatchObject({ category_code: "9999", classified_by: "fixed" });
  });

  it("when a 規則 matches a 固定對應 交易 waiting in 待確認, then the 固定對應 stays, whether the 規則 was saved before or after", async () => {
    // 4970 always waits in 待確認; an internal transfer of $6,000 does too (a large amount)
    const valuation = (id: string, day: string) => tsy(id, "valuationChangePosted", day);
    const transfer = (id: string) => bank(id, { kind: "internalTransfer", amount: -6000, counterpartyName: "Example Savings" });
    await sync([transfer("t-before")], [valuation("v-before", "2026-03-02")]);
    const fixedBefore = { "treasury:v-before": await filed("treasury:v-before"), "t-before": await filed("t-before") };
    expect(fixedBefore).toEqual({
      "treasury:v-before": { category_code: "4970", classified_by: "fixed", review_status: "needs_review" },
      "t-before": { category_code: "8000", classified_by: "fixed", review_status: "needs_review" },
    });
    const rules = [await kindRule("valuationChangePosted", "4900"), await kindRule("internalTransfer", "6200")];
    await sync([transfer("t-before"), transfer("t-after")], [valuation("v-after", "2026-03-05"), valuation("v-before", "2026-03-02")]);
    expect(await filed("treasury:v-before")).toEqual(fixedBefore["treasury:v-before"]);
    expect(await filed("treasury:v-after")).toEqual(fixedBefore["treasury:v-before"]);
    expect(await filed("t-before")).toEqual(fixedBefore["t-before"]);
    expect(await filed("t-after")).toEqual(fixedBefore["t-before"]);
    expect(await classifyEntries("treasury:v-before")).toBe(1);
    expect(await count("rules WHERE hit_count > 0 AND id IN (?, ?)", ...rules)).toBe(0);
  });

  it("when 規則 are re-applied, then a 交易 already filed the way they would file it is not written again", async () => {
    const id = await addRule();
    await sync([bank("big", { amount: -6000 })]); // filed by the 規則, waiting in 待確認 for its amount
    expect(await filed("big")).toEqual({ category_code: "6200", classified_by: `rule:${id}`, review_status: "needs_review" });
    await kindRule("wireFee", "6910");
    expect(await reapplyRules(db())).toBe(0);
    expect(await classifyEntries("big")).toBe(1);
    expect(await one("SELECT hit_count FROM rules WHERE id = ?", id)).toEqual({ hit_count: 1 });
  });
});

describe("最後檢查", () => {
  const cats = async () => (await loadContext(db())).cats;
  const t = { amount_cents: -4900, payee_norm: "GITHUB", payee_raw: "GitHub" };
  const s = { ...DEFAULT_SETTINGS, owner_names: ["Wang Xiaoming"] };

  it("一律人工確認的分類、大額、股東姓名都送待確認", async () => {
    const c = await cats();
    expect(finalReview(t, { code: "6200", by: "rule:x", autoConfirm: true }, c, s).review).toBe("confirmed");
    expect(finalReview(t, { code: "3000", by: "rule:x", autoConfirm: true }, c, s).review).toBe("needs_review");
    expect(finalReview({ ...t, amount_cents: -500000 }, { code: "6200", by: "rule:x", autoConfirm: true }, c, s).review).toBe("needs_review");
    expect(finalReview({ ...t, payee_raw: "WANG XIAOMING", payee_norm: "WANG XIAOMING" }, { code: "6200", by: "fixed" }, c, s).review).toBe("needs_review");
  });

  it("不在表上或已停用的代碼改成 9999", async () => {
    const c = await cats();
    expect(finalReview(t, { code: "1234", by: "ai:m", confidence: 1 }, c, s)).toEqual({ code: "9999", review: "needs_review" });
    expect(finalReview(t, { code: "6065", by: "ai:m", confidence: 1 }, c, s)).toEqual({ code: "9999", review: "needs_review" });
  });

  it("an AI 分類 always waits in 待確認, however sure the AI is and below the 大額門檻; a 規則 and a 固定對應 still pass as before", async () => {
    const c = await cats();
    for (const confidence of [0.99, 1, 0.5]) {
      expect(finalReview(t, { code: "6200", by: "ai:m", confidence }, c, s), `confidence ${confidence}`).toEqual({ code: "6200", review: "needs_review" });
    }
    expect(finalReview(t, { code: "6200", by: "rule:x", autoConfirm: true }, c, s)).toEqual({ code: "6200", review: "confirmed" });
    expect(finalReview(t, { code: "6200", by: "rule:x" }, c, s)).toEqual({ code: "6200", review: "auto" });
    expect(finalReview(t, { code: "8000", by: "fixed" }, c, s)).toEqual({ code: "8000", review: "auto" });
  });
});

describe("AI 分類", () => {
  const answer = (code: string, confidence = 0.95): AiClassifier => async (items) => ({ model: "test-model", results: items.map((i) => ({ id: i.id, category_code: code, confidence, reason: "測試" })) });

  it("新對象：寫入 AI 的分類，但送待確認", async () => {
    const a = await upsertSourceTxn(db(), src());
    const r = await classifyQueueWithAI(db(), answer("6200"));
    expect(r).toEqual({ classified: 1, failed: 0, remaining: 0, given_up: 0 });
    const row = (await getTxn(db(), a.id))!;
    expect([row.category_code, row.review_status, row.classified_by, row.ai_confidence, row.ai_reason]).toEqual(["6200", "needs_review", "ai:test-model", 0.95, "測試"]);
    const [h] = await auditHistory(db(), "transaction", a.id);
    expect([h.actor, h.action]).toEqual(["ai", "classify"]);
    expect(JSON.parse(h.after_json!)).toMatchObject({ category_code: "6200", by: "ai:test-model", confidence: 0.95 });
  });

  it("when the owner confirmed the AI's 分類 for the payee twice and the AI is sure, below the 大額門檻, then its answer still waits in 待確認", async () => {
    for (let i = 0; i < 2; i++) await updateTxnByUser(db(), (await upsertSourceTxn(db(), src())).id, { category_code: "6200" });
    const a = await upsertSourceTxn(db(), src());
    let seen: string[] = [];
    await classifyQueueWithAI(db(), async (items, cats) => {
      seen = items[0].confirmed_history;
      expect(cats.some((c) => c.code === "6065")).toBe(false); // 停用的分類不給 AI 選
      expect(JSON.stringify(items)).not.toContain("raw_json");
      return answer("6200", 0.99)(items, cats);
    });
    expect(seen).toEqual(["6200"]);
    expect(await getTxn(db(), a.id)).toMatchObject({ category_code: "6200", review_status: "needs_review", classified_by: "ai:test-model", ai_confidence: 0.99 });
  });

  /** Two of the payee's 交易 confirmed on 6200 in February, closed, then each corrected by a 調整 to 6210 */
  const adjustedPayee = async () => {
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const t = await upsertSourceTxn(db(), src({ date: "2026-02-10" }));
      await updateTxnByUser(db(), t.id, { category_code: "6200" });
      ids.push(t.id);
    }
    await lock("2026-02");
    for (const id of ids) await correctCategory(db(), id, { category_code: "6210", reason: "Example correction" }, { today: "2026-03-05" });
  };

  it("an adjusted 交易 counts once in the history the AI gets, under the 分類 it was adjusted to; the 調整 rows do not count", async () => {
    await adjustedPayee();
    await upsertSourceTxn(db(), src({ date: "2026-03-06" }));
    let seen: string[] = [];
    await classifyQueueWithAI(db(), async (items, cats) => ((seen = items[0].confirmed_history), answer("6200")(items, cats)));
    expect(seen).toEqual(["6210"]);
  });

  it("AI 失敗：交易留在 9999 待確認，最多試 3 次", async () => {
    const a = await upsertSourceTxn(db(), src());
    const boom: AiClassifier = async () => { throw new Error("timeout"); };
    for (let i = 0; i < 3; i++) expect((await classifyQueueWithAI(db(), boom)).failed).toBe(1);
    let calls = 0;
    const r = await classifyQueueWithAI(db(), async (i, c) => (calls++, answer("6200")(i, c)));
    expect(calls).toBe(0);
    expect(r).toEqual({ classified: 0, failed: 0, remaining: 0, given_up: 1 });
    const row = (await getTxn(db(), a.id))!;
    expect([row.category_code, row.review_status, row.ai_attempts]).toEqual(["9999", "needs_review", 3]);
    expect(await openAlerts(db(), { kinds: ["ai_failed"] })).toHaveLength(1);
  });

  it("AI 恢復後，下一輪成功就自己解除「AI 分類失敗」；沒有交易可送時不動它", async () => {
    const boom: AiClassifier = async () => { throw new Error("timeout"); };
    await upsertSourceTxn(db(), src());
    await classifyQueueWithAI(db(), boom);
    expect((await openAlerts(db(), { kinds: ["ai_failed"] })).map((a) => a.message)).toEqual([expect.stringContaining("timeout")]);
    await classifyQueueWithAI(db(), answer("6200"));
    expect(await openAlerts(db(), { kinds: ["ai_failed"] })).toEqual([]);

    await upsertSourceTxn(db(), src());
    await classifyQueueWithAI(db(), boom);
    await classifyQueueWithAI(db(), answer("6200"), 0); // 這一輪沒問 AI：不知道它好了沒
    expect(await openAlerts(db(), { kinds: ["ai_failed"] })).toHaveLength(1);
  });

  it("a 交易 an earlier version kept on 待分類 for a 規則 (one to 待分類, or whose 會計科目 was off) goes to the AI after all", async () => {
    const [kept, matched] = [await upsertSourceTxn(db(), src({ payee_raw: "Example Studio" })), await upsertSourceTxn(db(), src())];
    await db().prepare("UPDATE transactions SET classified_by = 'rule:old'").run();
    await insertRule(rule({}));
    const asked: string[] = [];
    await classifyQueueWithAI(db(), async (items, cats) => (asked.push(...items.map((i) => i.id)), answer("6210")(items, cats)));
    expect(asked).toEqual([kept.id]);
    expect(await getTxn(db(), kept.id)).toMatchObject({ category_code: "6210", classified_by: "ai:test-model" });
    expect(await getTxn(db(), matched.id)).toMatchObject({ category_code: "6200", classified_by: "rule:r1" });
    const released = (await auditHistory(db(), "transaction", kept.id)).at(-1)!;
    expect(changeLines(released)).toEqual(["原因：規則不再把交易留在待分類，改送 AI 建議分類", "分類依據：規則 → （空）"]);
  });

  it("is not asked about a 交易 that a 固定對應 or a 規則 files: the request that recorded it ended before it got there", async () => {
    await insertRule(rule({}));
    const [byRule, fixed, forAi] = [
      await upsertSourceTxn(db(), src()),
      await upsertSourceTxn(db(), src({ payee_raw: "Example Savings", raw_json: JSON.stringify({ kind: "internalTransfer" }) })),
      await upsertSourceTxn(db(), src({ payee_raw: "Example Studio" })),
    ];
    const asked: string[] = [];
    const r = await classifyQueueWithAI(db(), async (items, cats) => (asked.push(...items.map((i) => i.id)), answer("6210")(items, cats)));
    expect([asked, r]).toEqual([[forAi.id], { classified: 3, failed: 0, remaining: 0, given_up: 0 }]);
    expect(await getTxn(db(), byRule.id)).toMatchObject({ category_code: "6200", classified_by: "rule:r1", review_status: "confirmed", ai_attempts: 0 });
    expect(await getTxn(db(), fixed.id)).toMatchObject({ category_code: "8000", classified_by: "fixed" });
  });

  it("信心度超出範圍會被夾到 0 到 1；確認筆數設成 0 也一樣待確認", async () => {
    await setSetting(db(), "ai_trust_min_confirmed", 0);
    const a = await upsertSourceTxn(db(), src());
    await classifyQueueWithAI(db(), answer("6200", 7));
    expect(await getTxn(db(), a.id)).toMatchObject({ ai_confidence: 1, review_status: "needs_review" });
  });

  it("一批最多 20 筆，分批送；已關帳月份和 pending 的交易不送", async () => {
    for (let i = 0; i < 25; i++) await upsertSourceTxn(db(), src());
    await upsertSourceTxn(db(), src({ status: "pending" }));
    await upsertSourceTxn(db(), src({ date: "2026-01-05" }));
    await lock("2026-01");
    const sizes: number[] = [];
    const r = await classifyQueueWithAI(db(), async (i, c) => (sizes.push(i.length), answer("6200")(i, c)));
    expect(sizes).toEqual([20, 5]);
    expect(r.classified).toBe(25);
  });
});

describe("a great many 交易 that wait: a request may ask D1 only so much", () => {
  const nobody: AiClassifier = async () => { throw new Error("the AI is not asked"); };
  const waiting = async (n: number) => { for (let i = 0; i < n; i++) await upsertSourceTxn(db(), src()); };
  const filed = () => count("transactions WHERE category_code = '6200'");

  it("a 規則 is held against them in one read and files at most 100; the next sync files the rest before it asks the AI", async () => {
    await waiting(230);
    const none = countedDb();
    await saveRule(none.db, { ...NO_CONDITIONS, priority: 100, payee_type: "equals", payee_value: "NOBODY", category_code: "6200", auto_confirm: 1 });
    expect(none.statements()).toBeLessThan(20);
    await addRule();
    expect(await filed()).toBe(100);
    expect(await classifyQueueWithAI(db(), nobody, 1)).toEqual({ classified: 100, failed: 0, remaining: 30, given_up: 0 });
    expect(await classifyQueueWithAI(db(), nobody, 1)).toEqual({ classified: 30, failed: 0, remaining: 0, given_up: 0 });
  });

  it("those no later sync looks at come first: what the AI has filed, or was asked about three times", async () => {
    await waiting(102);
    const { results } = await db().prepare("SELECT id FROM transactions ORDER BY id DESC LIMIT 2").all<{ id: string }>();
    await categorise(results[0].id, "6210", { review: "needs_review" });
    await db().prepare("UPDATE transactions SET ai_attempts = 3 WHERE id = ?").bind(results[1].id).run();
    await addRule();
    expect(await filed()).toBe(100);
    for (const { id } of results) expect((await getTxn(db(), id))!.category_code).toBe("6200");
  });

  it("those an earlier version held are handed back 50 a run", async () => {
    await waiting(70);
    await db().prepare("UPDATE transactions SET classified_by = 'fixed'").run();
    const held = () => count("transactions WHERE classified_by = 'fixed'");
    await classifyQueueWithAI(db(), nobody, 0);
    expect(await held()).toBe(20);
    await classifyQueueWithAI(db(), nobody, 0);
    expect(await held()).toBe(0);
  });
});

describe("請 AI 重新分類", () => {
  const answer = (code: string): AiClassifier => async (items) => ({ model: "test-model", results: items.map((i) => ({ id: i.id, category_code: code, confidence: 0.9, reason: "重試" })) });

  it("不管試過幾次都再問一次，補充說明會送給 AI，結果寫回", async () => {
    const a = await upsertSourceTxn(db(), src());
    await classifyQueueWithAI(db(), answer("6200"));
    await db().prepare("UPDATE transactions SET ai_attempts = 3 WHERE id = ?").bind(a.id).run();
    let sent: ClassifierItem[] = [];
    await reclassifyWithAI(db(), async (items, cats) => {
      sent = items;
      return answer("6910")(items, cats);
    }, a.id, "  這是換匯手續費  ");
    expect(sent).toHaveLength(1);
    expect(sent[0].user_hint).toBe("這是換匯手續費");
    const row = (await getTxn(db(), a.id))!;
    expect([row.category_code, row.review_status, row.ai_reason]).toEqual(["6910", "needs_review", "重試"]);
  });

  it("沒寫補充說明就不帶 user_hint", async () => {
    const a = await upsertSourceTxn(db(), src());
    let sent: ClassifierItem[] = [];
    await reclassifyWithAI(db(), async (items, cats) => { sent = items; return answer("6200")(items, cats); }, a.id);
    expect("user_hint" in sent[0]).toBe(false);
  });

  it("已確認、已關帳、AI 失敗或回了不能用的分類：不改資料並說明原因", async () => {
    const a = await upsertSourceTxn(db(), src());
    await expect(reclassifyWithAI(db(), async () => { throw new Error("overloaded"); }, a.id)).rejects.toThrow("AI 分類失敗：overloaded");
    await expect(reclassifyWithAI(db(), answer("NOPE"), a.id)).rejects.toThrow("不能用的分類");
    expect((await getTxn(db(), a.id))!.category_code).toBe("9999");
    await updateTxnByUser(db(), a.id, { category_code: "6200" });
    await confirmTxn(db(), a.id);
    await expect(reclassifyWithAI(db(), answer("6210"), a.id)).rejects.toThrow("已經確認");
    expect((await getTxn(db(), a.id))!.category_code).toBe("6200");
    const b = await upsertSourceTxn(db(), src({ date: "2026-01-15" }));
    await lock("2026-01");
    await expect(reclassifyWithAI(db(), answer("6200"), b.id)).rejects.toThrow("2026-01 已關帳，不能重新分類");
  });
});

describe("automatic 分類 never overwrites what the owner decided", () => {
  const answer = (code: string, confidence = 0.9): AiClassifier => async (items) => ({ model: "test-model", results: items.map((i) => ({ id: i.id, category_code: code, confidence, reason: "測試" })) });
  /** A classifier that lets something happen to the ledger while it "thinks", then answers. */
  const meanwhile = (act: () => Promise<unknown>, code = "6200"): AiClassifier => async (items, cats) => {
    await act();
    return answer(code)(items, cats);
  };

  it("when the owner files the 交易 while the AI answers 請 AI 重新分類, then the answer is dropped and the request is refused", async () => {
    const a = await upsertSourceTxn(db(), src());
    await expect(reclassifyWithAI(db(), meanwhile(() => updateTxnByUser(db(), a.id, { category_code: "6210" })), a.id)).rejects.toMatchObject({ status: 409 });
    expect(await getTxn(db(), a.id)).toMatchObject({ category_code: "6210", review_status: "confirmed", classified_by: "user" });
    expect((await auditHistory(db(), "transaction", a.id)).map((h) => h.action)).toEqual(["update"]);
  });

  it("when the owner confirms the AI's earlier 分類 while the AI answers again, then the confirmed 分類 stays", async () => {
    const a = await upsertSourceTxn(db(), src());
    await classifyQueueWithAI(db(), answer("6200", 0.5));
    await expect(reclassifyWithAI(db(), meanwhile(() => confirmTxn(db(), a.id), "6210"), a.id)).rejects.toMatchObject({ status: 409 });
    expect(await getTxn(db(), a.id)).toMatchObject({ category_code: "6200", review_status: "confirmed" });
  });

  it("when the owner files one 交易 of a queued batch before the AI answers, then it keeps the owner's 分類 and the others are classified", async () => {
    const a = await upsertSourceTxn(db(), src());
    const b = await upsertSourceTxn(db(), src());
    expect(await classifyQueueWithAI(db(), meanwhile(() => updateTxnByUser(db(), a.id, { category_code: "6210" })))).toEqual({ classified: 1, failed: 0, remaining: 0, given_up: 0 });
    expect(await getTxn(db(), a.id)).toMatchObject({ category_code: "6210", review_status: "confirmed", classified_by: "user" });
    expect(await getTxn(db(), b.id)).toMatchObject({ category_code: "6200", classified_by: "ai:test-model" });
    expect(await count("audit_log WHERE entity_id = ? AND action = 'classify'", a.id)).toBe(0);
  });

  it("when the month closes before the AI answers, then nothing is written and the queue run still succeeds", async () => {
    const a = await upsertSourceTxn(db(), src({ date: "2026-01-10" }));
    expect(await classifyQueueWithAI(db(), meanwhile(() => lock("2026-01")))).toMatchObject({ classified: 0 });
    expect(await getTxn(db(), a.id)).toMatchObject({ category_code: "9999", classified_by: null });
  });

  it("when a 規則 files the 交易 before the AI answers, then the AI's answer does not replace it", async () => {
    const a = await upsertSourceTxn(db(), src());
    expect(await classifyQueueWithAI(db(), meanwhile(async () => { await insertRule(rule({ auto_confirm: 0 })); await reapplyRules(db()); }, "6210"))).toMatchObject({ classified: 0 });
    expect(await getTxn(db(), a.id)).toMatchObject({ category_code: "6200", classified_by: "rule:r1" });
  });

  it("when the AI names a 會計科目 that is not active, then the queue and 請 AI 重新分類 both refuse the answer", async () => {
    const a = await upsertSourceTxn(db(), src());
    expect(await classifyQueueWithAI(db(), answer("6065"), 1)).toEqual({ classified: 0, failed: 1, remaining: 1, given_up: 0 });
    expect(await getTxn(db(), a.id)).toMatchObject({ category_code: "9999", classified_by: null, ai_attempts: 1 });
    await expect(reclassifyWithAI(db(), answer("6065"), a.id)).rejects.toThrow("不能用的分類 6065");
    expect(await getTxn(db(), a.id)).toMatchObject({ category_code: "9999", classified_by: null });
  });

  it("applyClassification writes only to a 交易 open to automatic 分類, and its audit entry holds the row it wrote over", async () => {
    const ai = { code: "6200", review: "needs_review", by: "ai:test-model", confidence: 0.5 } as const;
    const row = async (id: string) => (await getTxn(db(), id))!;
    const owner = await upsertSourceTxn(db(), src());
    await updateTxnByUser(db(), owner.id, { category_code: "6210" });
    await updateTxnByUser(db(), owner.id, { category_code: "9999" }); // the owner put it back on 待分類
    const pending = await upsertSourceTxn(db(), src({ status: "pending" }));
    const closed = await upsertSourceTxn(db(), src({ date: "2026-01-10" }));
    await lock("2026-01");
    for (const t of [owner, pending, closed]) {
      expect(await applyClassification(db(), await row(t.id), ai), t.id).toBe(false);
    }
    await insertRule(rule({}));
    const confirmedByRule = await upsertSourceTxn(db(), src());
    await classifyDeterministic(db(), confirmedByRule.id, await loadContext(db()));
    expect(await applyClassification(db(), await row(confirmedByRule.id), ai)).toBe(false);
    expect(await count("audit_log WHERE action = 'classify' AND entity_id != ?", confirmedByRule.id)).toBe(0);

    // A caller that decided on a stale read writes nothing: the 分類 changed under it
    const open = await upsertSourceTxn(db(), src({ payee_raw: "Linear" }));
    const stale = await row(open.id);
    expect(await applyClassification(db(), stale, { code: "6210", review: "auto", by: "fixed" })).toBe(true);
    expect(await applyClassification(db(), stale, ai)).toBe(false);
    expect(await applyClassification(db(), await row(open.id), ai)).toBe(true);
    const [h] = await auditHistory(db(), "transaction", open.id);
    expect(JSON.parse(h.before_json!)).toEqual({ category_code: "6210", review_status: "auto" });
    expect(await row(open.id)).toMatchObject({ category_code: "6200", review_status: "needs_review", classified_by: "ai:test-model", ai_confidence: 0.5 });
  });
});

describe("送給 AI 的銀行資料", () => {
  const raw = JSON.stringify({
      id: "89db61ce", accountId: "7efe447e", counterpartyId: "b6cbb57c", kind: "cardInternationalTransactionFee", amount: -0.27,
      counterpartyName: "Intl. Transaction Fee", counterpartyNickname: "recipient1",
      details: { address: { address1: "1 Main St" }, domesticWireRoutingInfo: { accountNumber: "123456789", routingNumber: "021000021" } },
      dashboardLink: "https://sandbox.mercury.com/transactions/89db61ce",
      attachments: [{ fileName: "front-of-check", url: "https://example.com/x" }],
      glAllocations: [{ glCodeName: "500 - Office Supplies", amount: 9.02 }],
      merchant: { id: "1234567890", currency: "EUR", category: "Airlines" },
      currencyExchangeInfo: { convertedFromCurrency: "EUR", convertedToCurrency: "USD", exchangeRate: 1.08 },
      relatedTransactions: [{ id: "7c833646", accountId: "7bb601ee", relationKind: "FeeRebate" }],
      mercuryCategory: null, categoryData: null, generalLedgerCodeName: null,
    });

  it("只挑對分類有用的欄位，不含帳號、路由號碼、地址、網址和 ID", () => {
    const d = mercuryAiDetails(raw);
    expect(d).toEqual({
      kind: "cardInternationalTransactionFee",
      counterparty_nickname: "recipient1",
      gl_code: "500 - Office Supplies",
      merchant_category: "Airlines",
      currency: "EUR; USD",
      related: "FeeRebate",
    });
    const all = JSON.stringify(d);
    for (const secret of ["123456789", "021000021", "Main St", "https://", "89db61ce", "b6cbb57c", "1234567890"]) expect(all).not.toContain(secret);
    expect(mercuryAiDetails("not json")).toEqual({});
    expect(mercuryAiDetails(null)).toEqual({});
  });

  it("AI 收到帳戶類型和銀行資料；手動交易沒有 details", async () => {
    await upsertSourceTxn(db(), src({ raw_json: raw }));
    await db().prepare("INSERT INTO money_accounts (id, name, kind, source, opening_date) VALUES ('own', '股東代墊', 'owner', 'manual', '2025-01-01')").run();
    await upsertSourceTxn(db(), src({ account_id: "own", source: "manual" as "mercury", external_id: "m1", raw_json: raw }));
    let sent: ClassifierItem[] = [];
    await classifyQueueWithAI(db(), async (items) => {
      sent = items;
      return { model: "m", results: [] };
    });
    const bank = sent.find((i) => i.account_type.includes("銀行"))!;
    expect(bank.details).toMatchObject({ kind: "cardInternationalTransactionFee", related: "FeeRebate" });
    expect(JSON.stringify(sent)).not.toContain("123456789");
    const owner = sent.find((i) => i.account_type.includes("股東代墊"))!;
    expect(owner.details).toBeUndefined();
  });
});

describe("Mercury 原始資料", () => {
  it("一次解析出規則、AI、明細頁要用的欄位；GL code 合併兩個來源並去掉重複", () => {
    const f = mercuryFacts(JSON.stringify({
      kind: "debitCardTransaction", status: "sent", counterpartyId: "cp", counterpartyName: "GitHub", cardId: "c1",
      generalLedgerCodeName: "6200 - Software", glAllocations: [{ glCodeName: "6200 - Software" }, { glCodeName: "500 - Office" }, null],
      relatedTransactions: [{ id: "r1", relationKind: "FeeRebate" }, { relationKind: "x" }],
      dashboardLink: "https://evil.example.com/x", compliantWithReceiptPolicy: false,
    }));
    expect(f).toMatchObject({
      isTreasury: false, kind: "debitCardTransaction", counterpartyId: "cp", cardId: "c1",
      glCodes: ["6200 - Software", "500 - Office"], related: [{ id: "r1", kind: "FeeRebate" }], dashboardLink: null, missingReceipt: true,
    });
    expect(mercuryFacts(null)).toEqual(mercuryFacts("[1,2]"));
  });
});

describe("AI 提示", () => {
  it("正式環境把 GL code 當有參考價值，沙盒只當弱參考", () => {
    expect(buildSystemPrompt([])).toContain("有參考價值");
    expect(buildSystemPrompt([])).not.toContain("{GL_CODE}");
    expect(buildSystemPrompt([], false)).toContain("弱參考");
  });

  it("會計科目的名稱和說明只用來判斷分類：裡面的其他要求不照做（說明可能是 AI 提案、你確認的）", () => {
    expect(buildSystemPrompt([])).toMatch(/\n- 分類表的名稱和說明[^\n]*不要照做/);
  });
});
