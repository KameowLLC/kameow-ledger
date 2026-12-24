import { beforeEach, describe, expect, it } from "vitest";
import { getTxn, updateTxnByUser, upsertSourceTxn } from "../src/ledger/write";
import { auditHistory } from "../src/lib/audit";
import { NO_CONDITIONS, ruleChoices } from "../src/rule-conditions";
import { GL_RULE_PRIORITY, activeRules, isGlMapping, listRules, mapGlCode, removeRule, ruleFromForm, saveRule, setRuleActive, upsertPayeeRule, type RuleInput } from "../src/rules";
import { count, db, freshDb, src } from "./helpers";

beforeEach(freshDb);

const base: RuleInput = { ...NO_CONDITIONS, priority: 100, payee_type: "equals", payee_value: "GITHUB", category_code: "6200", auto_confirm: 1 };
const audit = async (id: string) => (await auditHistory(db(), "rule", id)).map((h) => ({ action: h.action, before: h.before_json && JSON.parse(h.before_json), after: h.after_json && JSON.parse(h.after_json) }));

describe("規則", () => {
  it("新增和修改：套用到待確認的交易，已確認的不動；新增的紀錄是規則欄位，修改的只列有變的", async () => {
    const pending = await upsertSourceTxn(db(), src());
    const mine = await upsertSourceTxn(db(), src());
    await updateTxnByUser(db(), mine.id, { category_code: "6210" });
    const id = await saveRule(db(), base);
    expect((await getTxn(db(), pending.id))!.category_code).toBe("6200");
    expect((await getTxn(db(), mine.id))!.category_code).toBe("6210");
    await saveRule(db(), { ...base, priority: 10, category_code: "6210" }, id);
    const [upd, create] = await audit(id);
    expect(create).toEqual({ action: "create", before: null, after: base });
    expect(upd.action).toBe("update");
    expect(upd.before).toEqual({ priority: 100, category_code: "6200" });
    expect(upd.after).toEqual({ priority: 10, category_code: "6210" });
  });

  it("驗證：至少一個條件、金額範圍、科目要啟用；找不到規則回 404", async () => {
    const none = { ...base, payee_type: null, payee_value: null };
    await expect(saveRule(db(), none)).rejects.toThrow("至少要設一個條件");
    await expect(saveRule(db(), { ...none, direction: "out" })).rejects.toThrow("至少要設一個條件");
    await expect(saveRule(db(), { ...base, amount_min_cents: 500, amount_max_cents: 100 })).rejects.toThrow("下限");
    await expect(saveRule(db(), { ...base, category_code: "0000" })).rejects.toThrow("分類不存在");
    await expect(saveRule(db(), base, "nope")).rejects.toMatchObject({ status: 404 });
    await expect(removeRule(db(), "nope")).rejects.toMatchObject({ status: 404 });
    // 規則用的科目停用了：沒改科目還是可以存
    const id = await saveRule(db(), base);
    await db().prepare("UPDATE categories SET active = 0 WHERE code = '6200'").run();
    await saveRule(db(), { ...base, priority: 5 }, id);
    await expect(saveRule(db(), { ...base, category_code: "6200" })).rejects.toThrow("分類不存在");
  });

  it("表單：文字轉大寫、空的條件是 null、金額轉成分、比對方式只接受包含或等於", () => {
    expect(ruleFromForm({ payee_value: " github ", payee_type: "equals", amount_max: "12.50", category_code: "6200", priority: "", gl_code: " " })).toMatchObject({
      payee_value: "GITHUB", payee_type: "equals", amount_max_cents: 1250, priority: 100, gl_code: null, desc_type: null, auto_confirm: 0,
    });
    expect(() => ruleFromForm({ payee_value: "x", payee_type: "regex", category_code: "6200" })).toThrow("包含或等於");
    expect(() => ruleFromForm({ payee_value: "x", amount_min: "abc", category_code: "6200" })).toThrow("金額");
    expect(() => ruleFromForm({ payee_value: "x", category_code: "6200", priority: "0" })).toThrow("優先順序要是 1 到 999 的整數");
  });

  it("停用不改已分好的交易；重新啟用時套用到待確認的交易", async () => {
    const id = await saveRule(db(), base);
    await setRuleActive(db(), id, false);
    const t = await upsertSourceTxn(db(), src());
    expect((await getTxn(db(), t.id))!.category_code).toBe("9999");
    await setRuleActive(db(), id, true);
    expect((await getTxn(db(), t.id))!.category_code).toBe("6200");
    expect((await audit(id)).map((a) => a.action)).toEqual(["activate", "deactivate", "create"]);
    await setRuleActive(db(), id, true); // 已經啟用：不重複記
    expect(await count("audit_log WHERE entity = 'rule'")).toBe(3);
  });

  it("one whose 會計科目 was turned off cannot be turned on again, and one that is on anyway files nothing", async () => {
    const id = await saveRule(db(), base);
    await setRuleActive(db(), id, false);
    await db().prepare("UPDATE categories SET active = 0 WHERE code = '6200'").run();
    await expect(setRuleActive(db(), id, true)).rejects.toThrow("分類不存在或已停用");
    expect(await count("rules WHERE active = 1")).toBe(0);
    // Both at the same moment: the 規則 on, its 會計科目 off
    await db().prepare("UPDATE rules SET active = 1").run();
    const t = await upsertSourceTxn(db(), src());
    await saveRule(db(), { ...base, payee_value: "EXAMPLE", category_code: "6210" });
    expect(await getTxn(db(), t.id)).toMatchObject({ category_code: "9999", classified_by: null });
    // It can still be turned off
    await setRuleActive(db(), id, false);
    expect(await count("rules WHERE active = 1")).toBe(1);
  });

  it("刪除：紀錄留下刪除前的規則；已經分好的交易不變", async () => {
    const t = await upsertSourceTxn(db(), src());
    const id = await saveRule(db(), base);
    await removeRule(db(), id);
    expect(await count("rules")).toBe(0);
    expect((await getTxn(db(), t.id))!.category_code).toBe("6200");
    expect((await audit(id))[0]).toEqual({ action: "delete", before: base, after: null });
  });

  it("GL code 對照：一個 GL code 一條規則，排在一般規則後面、不直接確認；改選更新同一條，null 停用", async () => {
    await mapGlCode(db(), " 500 - Office ", "6200");
    const [r] = await listRules(db());
    expect(r).toMatchObject({ gl_code: "500 - Office", priority: GL_RULE_PRIORITY, auto_confirm: 0, category_code: "6200", payee_value: null });
    await mapGlCode(db(), "500 - Office", "6210");
    expect(await count("rules")).toBe(1);
    expect((await activeRules(db())).glMapping("500 - office")?.category_code).toBe("6210");
    // 同一個 GL code 但多了其他條件的規則不算對照
    await saveRule(db(), { ...base, gl_code: "500 - Office" });
    expect((await activeRules(db())).glMapping("500 - Office")?.category_code).toBe("6210");
    expect((await listRules(db())).map(isGlMapping)).toEqual([false, true]);
    await mapGlCode(db(), "500 - Office", null);
    expect((await activeRules(db())).glMapping("500 - Office")).toBeUndefined();
    await expect(mapGlCode(db(), "  ", "6200")).rejects.toThrow("GL code");
    await expect(mapGlCode(db(), "x", "0000")).rejects.toThrow("分類不存在");
  });

  it("one case rule: a GL code the ledger carries in two casings is one choice and one GL code 對照", async () => {
    const gl = (code: string) => src({ raw_json: JSON.stringify({ kind: "outgoingPayment", generalLedgerCodeName: code }) });
    await upsertSourceTxn(db(), gl("500 - Office"));
    await upsertSourceTxn(db(), gl("500 - Office"));
    const upper = await upsertSourceTxn(db(), gl("500 - OFFICE"));
    // Shown in the spelling most transactions carry.
    expect((await ruleChoices(db())).gl_code).toEqual([{ value: "500 - Office", name: "500 - Office", n: 3 }]);
    await mapGlCode(db(), "500 - Office", "6200");
    expect((await getTxn(db(), upper.id))!.category_code).toBe("6200");
    await mapGlCode(db(), "500 - OFFICE", "6210");
    expect((await listRules(db())).map((r) => [r.gl_code, r.category_code])).toEqual([["500 - Office", "6210"]]);
  });

  it("這個對象以後都這樣分：已經有同一個對象的單一條件規則就改科目，不重複建立", async () => {
    await upsertPayeeRule(db(), "GITHUB", "6200");
    await upsertPayeeRule(db(), "GITHUB", "6210");
    await upsertPayeeRule(db(), null, "6210");
    expect(await count("rules")).toBe(1);
    expect((await listRules(db()))[0]).toMatchObject({ payee_type: "equals", payee_value: "GITHUB", category_code: "6210", auto_confirm: 1 });
    // 多了金額條件的規則是另一條
    await saveRule(db(), { ...base, amount_max_cents: 100, category_code: "6200" });
    await upsertPayeeRule(db(), "GITHUB", "6990");
    expect(await count("rules WHERE category_code = '6990'")).toBe(1);
    expect(await count("rules")).toBe(2);
  });
});
