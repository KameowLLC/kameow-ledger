import { beforeEach, describe, expect, it } from "vitest";
import { COA_FIELDS, NEW_SORT_ORDER, categoryFromForm, newCategoryFromForm, newCategoryProblem } from "../src/categories";
import { DEADLINE_FIELDS, deadlineFromForm } from "../src/deadlines";
import { UNLOCK_REASON } from "../src/ledger/periods";
import { TXN_FIELDS, createManualTxn, manualTxnFromForm, upsertSourceTxn } from "../src/ledger/write";
import { checkbox, choiceField, dayField, moneyField, numberField, optional, pickField, readForm, readSent, str, textField } from "../src/lib/form";
import { RULE_FIELDS, ruleFromForm } from "../src/rules";
import { SETTING_FIELDS, getSettings, saveSettings, settingsFromForm } from "../src/settings";
import { categorise, count, db, freshDb, html, lock, post, src } from "./helpers";

beforeEach(freshDb);

const SETTINGS_FORM = { large_amount: "5,000", confidence_threshold: "0.85", ai_trust_min_confirmed: "2", formation_date: "2024-05-20", reminder_days: "30", owner_names: "" };
const TXN_FORM = { account_id: "owner_paid", txn_date: "2026-03-05", amount: "1,234.5", direction: "out", payee: " Apple ", category_code: "1500", description: "", note: "筆電" };

/** What reading a form is refused with, or null. */
const refusal = (read: () => unknown): string | null => {
  try {
    read();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
};

describe("表單的小工具", () => {
  it("文字去空白；空的是 null；核取方塊沒送就不改", () => {
    expect(str("  a ")).toBe("a");
    expect(str(undefined)).toBe("");
    expect(str(new File([], "x"))).toBe("");
    expect(optional(" ")).toBeNull();
    expect(checkbox("1")).toBe(true);
    expect(checkbox("0")).toBe(false);
    expect(checkbox(undefined)).toBeUndefined();
  });

  it("a line break is one character, as the page's maxlength counts it: a browser sends it as two", () => {
    expect(str("a\r\nb\rc\nd\r\n")).toBe("a\nb\nc\nd");
    const text = Array.from({ length: 250 }, () => "x").join("\n"); // 499 characters
    expect(textField("說明", 500).read(text.replaceAll("\n", "\r\n"))).toBe(text);
  });
});

describe("a field described once", () => {
  it("text: the control, the check and the AI tool's schema hold the same limit; only a required one refuses nothing", () => {
    const name = textField("名稱", 5, { required: true });
    const note = textField("備註", 5);
    expect([name.input, note.input]).toEqual([{ maxlength: 5, required: true }, { maxlength: 5, required: false }]);
    expect([name.read(" abc "), note.read(" "), note.read(undefined)]).toEqual(["abc", "", ""]);
    for (const bad of ["", "  ", undefined, "abcdef"]) expect(refusal(() => name.read(bad)), String(bad)).toBe("名稱要填，最多 5 字");
    expect(refusal(() => note.read("abcdef"))).toBe("備註最多 5 字");
    expect([name.problem("abcde"), note.problem(null)]).toEqual([null, null]);
    expect([note.schema.safeParse("abcde").success, note.schema.safeParse("abcdef").success]).toEqual([true, false]);
  });

  it("a number: plain digits in its range; left empty it means what the field says, or is refused, and is never taken as 0", () => {
    const rate = numberField("信心度", { min: 0, max: 1, integer: false });
    const order = numberField("優先順序", { min: 1, max: 999, empty: 100 });
    expect([rate.read("0"), rate.read(" 0.9 "), rate.read(".85"), rate.read("1."), order.read("7"), order.read("")]).toEqual([0, 0.9, 0.85, 1, 7, 100]);
    for (const bad of ["", undefined, "85", "-0.1", "x", "0x1", "1e0", "0.5.5", ".", "Infinity"]) expect(refusal(() => rate.read(bad)), String(bad)).toBe("信心度要是 0 到 1 的數字");
    for (const bad of ["0", "1000", "1.5"]) expect(refusal(() => order.read(bad)), bad).toBe("優先順序要是 1 到 999 的整數");
    // The browser asks for one that cannot be empty, and shows what an empty one means
    expect(rate.input).toMatchObject({ required: true });
    expect(order.input).toMatchObject({ min: "1", max: "999", required: false, placeholder: "100" });
    expect([order.schema.safeParse(999).success, order.schema.safeParse(1000).success, order.schema.safeParse(1.5).success]).toEqual([true, false, false]);
  });

  it("a day that exists, an amount over zero in cents, one of a list", () => {
    const [due, since] = [dayField("到期日"), dayField("公司成立日", { empty: "" })];
    expect([due.read("2026-04-01"), since.read("")]).toEqual(["2026-04-01", ""]);
    expect(refusal(() => due.read(""))).toBe("到期日：格式是 YYYY-MM-DD");
    expect(refusal(() => due.read("2026-04-31"))).toBe("到期日：沒有這一天");
    const amount = moneyField("金額");
    expect([amount.read("$1,234.5"), amount.read("0.01")]).toEqual([123450, 1]);
    for (const bad of ["", "abc", "0", "-5", "99999999999999999999"]) expect(refusal(() => amount.read(bad)), bad).toBe("金額格式不對，請輸入正數，例如 49.00");
    const repeat = choiceField("重複方式", [0, 1, 12], { empty: 0 });
    expect([repeat.read("12"), repeat.read("")]).toEqual([12, 0]);
    for (const bad of ["2", "01", "x"]) expect(refusal(() => repeat.read(bad)), bad).toBe("重複方式不對");
    expect(refusal(() => pickField("分類").read(" "))).toBe("要選一個分類");
  });

  it("a form is read whole: one refusal says everything wrong with it; the fields not sent can be left out", () => {
    const fields = { name: textField("名稱", 5, { required: true }), days: numberField("到期前幾天開始提醒", { min: 7, max: 120 }) };
    expect(readForm({ name: "a", days: "30", other: "x" }, fields)).toEqual({ name: "a", days: 30 });
    expect(refusal(() => readForm({ name: "", days: "3" }, fields))).toBe("名稱要填，最多 5 字；到期前幾天開始提醒要是 7 到 120 的整數");
    expect(readSent({ days: "30" }, fields)).toEqual({ days: 30 });
    expect(refusal(() => readSent({ days: "" }, fields))).toBe("到期前幾天開始提醒要是 7 到 120 的整數");
  });
});

describe("新增交易表單", () => {
  it.each([
    [{}, { amount_cents: -123450, payee: "Apple", description: null, note: "筆電" }],
    [{ direction: "in" }, { amount_cents: 123450 }],
    [{ amount: "$49" }, { amount_cents: -4900 }],
  ])("%j", (over, want) => {
    expect(manualTxnFromForm({ ...TXN_FORM, ...over })).toMatchObject(want);
  });
  it.each([
    [{ amount: "abc" }, "金額格式不對"],
    [{ amount: "0" }, "金額格式不對"],
    [{ amount: "-5" }, "金額格式不對"],
    [{ txn_date: "2026/03/05" }, "日期：格式是 YYYY-MM-DD"],
    // A day that does not exist: no report would have it, since its month is none
    [{ txn_date: "2025-13-01" }, "日期：沒有這一天"],
    [{ txn_date: "2025-02-29" }, "日期：沒有這一天"],
    // More than integer cents can hold
    [{ amount: "99999999999999999999" }, "金額格式不對"],
    [{ payee: "" }, "對象要填，最多 200 字"],
    [{ account_id: "", category_code: "" }, "要選一個帳戶；要選一個分類"],
    [{ txn_date: "2999-01-01", payee: "" }, "日期不能是未來；對象要填，最多 200 字"],
    // Neither money out nor in: not taken for one of them
    [{ direction: "sideways" }, "方向不對"],
  ])("擋下 %j", (over, msg) => {
    expect(() => manualTxnFromForm({ ...TXN_FORM, ...over })).toThrow(msg);
  });
  it("a refusal by the write says everything wrong too: the month is closed, and the 會計科目 is none a 股東代墊 can have", async () => {
    await lock("2026-03");
    const res = await post("/transactions", { ...TXN_FORM, category_code: "4000" });
    expect([res.status, await res.text()]).toEqual([409, "2026-03 已關帳，不能新增交易到這個月；4000 營業收入 不是費用或資產分類；股東代墊要記成實際買了什麼"]);
  });

  it("日期不能是未來：不經過表單也擋", async () => {
    const input = manualTxnFromForm(TXN_FORM);
    await expect(createManualTxn(db(), { ...input, txn_date: "2026-03-06" }, "2026-03-05")).rejects.toThrow("日期不能是未來");
    await createManualTxn(db(), input, "2026-03-05");
    expect(await count("transactions WHERE source = 'manual'")).toBe(1);
  });
});

describe("設定", () => {
  it("表單：金額、姓名一行一個；沒送的欄位不動", () => {
    const v = settingsFromForm({ ...SETTINGS_FORM, owner_names: "Jane\n\n  Lin \n", reminder_email: "1" });
    expect(v).toMatchObject({ large_amount_cents: 500000, owner_names: ["Jane", "Lin"], reminder_email: true });
    for (const k of ["archive_email", "backup_email", "theme", "email_mode", "company_name", "ai_provider"] as const) expect(v[k], k).toBeUndefined();
    expect(Object.values(settingsFromForm({})).every((x) => x === undefined)).toBe(true);
    expect(() => settingsFromForm({ ...SETTINGS_FORM, large_amount: "0" })).toThrow("大額門檻格式不對");
    expect(() => settingsFromForm({ ...SETTINGS_FORM, reminder_days: "200" })).toThrow("到期前幾天開始提醒要是 7 到 120 的整數");
    expect(settingsFromForm({ ...SETTINGS_FORM, formation_date: "" })).toMatchObject({ formation_date: "" });
    expect(() => settingsFromForm({ ...SETTINGS_FORM, formation_date: "2024-02-30" })).toThrow("公司成立日：沒有這一天");
  });

  it("a number left empty is refused, and the setting keeps its value: it does not become 0", async () => {
    const saved = await getSettings(db());
    for (const [name, label] of [
      ["confidence_threshold", "AI 信心度門檻"], ["ai_trust_min_confirmed", "確認幾筆後預先勾選「這個對象以後都這樣分」"], ["reminder_days", "到期前幾天開始提醒"], ["large_amount", "大額門檻"],
    ]) {
      const res = await post("/settings", { ...SETTINGS_FORM, formation_date: "", [name]: "" });
      expect([res.status, (await res.text()).startsWith(label)], name).toEqual([400, true]);
    }
    expect(await getSettings(db())).toEqual(saved);
  });

  it("85 for a threshold from 0 to 1: refused in the page's words, naming the field", async () => {
    const res = await post("/settings", { ...SETTINGS_FORM, confidence_threshold: "85" });
    expect([res.status, await res.text()]).toEqual([400, "AI 信心度門檻要是 0 到 1 的數字"]);
  });

  it("a formation date in the future is refused with the form's other wrong fields, all in one go", async () => {
    const res = await post("/settings", { ...SETTINGS_FORM, formation_date: "2999-01-01", reminder_days: "3" });
    expect([res.status, await res.text()]).toEqual([400, "公司成立日不能是未來；到期前幾天開始提醒要是 7 到 120 的整數"]);
  });

  it("儲存：成立日不能是未來、姓名最多 20 個；有改才重新檢查提醒事項", async () => {
    await expect(saveSettings(db(), { formation_date: "2026-04-01" }, { today: "2026-03-20" })).rejects.toThrow("公司成立日不能是未來");
    const names = Array.from({ length: 25 }, (_, i) => `N${i}`);
    await saveSettings(db(), { owner_names: names }, { today: "2026-03-20" });
    expect((await getSettings(db())).owner_names).toHaveLength(20);

    expect(await count("deadlines")).toBe(0);
    expect(await saveSettings(db(), { formation_date: "2024-05-20" }, { today: "2026-03-20" })).toEqual(["formation_date"]);
    expect(await count("deadlines WHERE kind != 'custom'")).toBeGreaterThan(0); // 改了成立日：產生內建期限
    expect(await saveSettings(db(), { formation_date: "2024-05-20" }, { today: "2026-03-20" })).toEqual([]);
  });
});

describe("提醒事項、規則和會計科目表單", () => {
  it("提醒事項：沒選類別是其他；舊的每年重複核取方塊；寫錯的欄位都說出來", () => {
    expect(deadlineFromForm({ title: "網域", due_date: "2026-04-01", note: "", repeat_months: "1", category: "renewal" })).toEqual({ title: "網域", due_date: "2026-04-01", note: null, repeat_months: 1, category: "renewal" });
    expect(deadlineFromForm({ title: "x", due_date: "2026-04-01", repeat_yearly: "1" })).toMatchObject({ repeat_months: 12, category: "other" });
    expect(refusal(() => deadlineFromForm({ title: "", due_date: "2026-04-31" }))).toBe("項目要填，最多 200 字；到期日：沒有這一天");
    expect(refusal(() => deadlineFromForm({ title: "x", due_date: "2026-04-01", category: "subscription", repeat_months: "2" }))).toBe("重複方式不對；類別不對");
  });

  it("規則：優先順序留空是 100；寫錯時說出欄位", () => {
    const ok = { payee_type: "contains", payee_value: "x", category_code: "6200" };
    expect(ruleFromForm({ ...ok, priority: "" }).priority).toBe(100);
    expect(refusal(() => ruleFromForm({ ...ok, priority: "0", category_code: "" }))).toBe("優先順序要是 1 到 999 的整數；要選一個分類");
    // Its conditions are fields of the same form
    expect(refusal(() => ruleFromForm({ payee_value: "x".repeat(201), amount_min: "abc", priority: "", category_code: "" }))).toBe("要選一個分類；對象最多 200 字；金額範圍格式不對");
  });

  it("規則: what is wrong with it as a whole is said in one go too", async () => {
    const res = await post("/rules", { direction: "out", amount_min: "50", amount_max: "20", category_code: "9999" });
    expect([res.status, await res.text()]).toEqual([
      400, "至少要設一個條件：對象、描述、GL code、交易類型、Mercury 對象、卡片或 Stripe 商品；金額下限不能大於上限；規則要選一個分類，不能是待分類",
    ]);
  });

  it("會計科目：新增一律啟用；類型不對擋下；排序留空就排在系統附的科目後面", () => {
    expect(categoryFromForm({ name: " 雲端 ", description: "d", irs_ref: "", sort_order: "" })).toEqual({ name: "雲端", description: "d", irs_ref: null, always_review: false, active: false, sort_order: NEW_SORT_ORDER });
    expect(newCategoryFromForm({ kind: "expense", code: "6230", name: "n", description: "d" })).toMatchObject({ code: "6230", kind: "expense", edit: { active: true, sort_order: NEW_SORT_ORDER } });
    expect(refusal(() => newCategoryFromForm({ kind: "nope", code: "6230", name: "n", description: "d" }))).toBe("類型不對");
    expect(refusal(() => newCategoryFromForm({ kind: "expense", code: "4230", name: "", description: "d" }))).toBe("費用的代碼要是 4 位數、5、6、7 開頭；名稱要填，最多 50 字");
    expect(refusal(() => newCategoryFromForm({ kind: "nope", code: "4230", name: "", description: "d" }))).toBe("類型不對；名稱要填，最多 50 字");
  });

  it("會計科目: a code that is taken is said with the rest", async () => {
    expect((await newCategoryProblem(db(), "6200", "expense", { name: "", description: "d", irs_ref: null, always_review: false, active: true, sort_order: 1 }))?.message).toBe("名稱要填，最多 50 字；代碼 6200 已經有了");
  });
});

describe("a limit the page states is held by the server too", () => {
  it("新增交易's 描述: over 500 is refused, with nothing recorded", async () => {
    const res = await post("/transactions", { ...TXN_FORM, description: "x".repeat(501) });
    expect([res.status, await res.text()]).toEqual([400, "描述最多 500 字"]);
    expect(await count("transactions")).toBe(0);
    // Not only through the form: the write itself holds it
    await expect(createManualTxn(db(), { ...manualTxnFromForm(TXN_FORM), description: "x".repeat(501) }, "2026-03-05")).rejects.toThrow("描述最多 500 字");
    await expect(createManualTxn(db(), { ...manualTxnFromForm(TXN_FORM), payee: "x".repeat(201) }, "2026-03-05")).rejects.toThrow("對象要填，最多 200 字");
  });

  it("解除關帳's reason: over 300 is refused, and the month stays closed", async () => {
    await lock("2025-03");
    for (const reason of ["x".repeat(301), " "]) {
      const res = await post("/periods/2025-03/unlock", { reason });
      expect([res.status, await res.text()]).toEqual([400, "解除原因要填，最多 300 字"]);
    }
    expect(await count("period_locks")).toBe(1);
    expect((await post("/periods/2025-03/unlock", { reason: "x".repeat(300) })).status).toBe(303);
    expect(await count("period_locks")).toBe(0);
  });

  it("a 調整's reason is refused under its own name, not 備註's", async () => {
    const { id } = await upsertSourceTxn(db(), src({ date: "2025-03-05", amount_cents: -900 }));
    await categorise(id, "6200");
    await lock("2025-03");
    for (const reason of ["x".repeat(501), ""]) {
      const res = await post(`/transactions/${id}/adjust`, { category_code: "6210", reason });
      expect([res.status, await res.text()]).toEqual([400, "調整原因要填，最多 500 字"]);
    }
    expect(await count("transactions WHERE adjusts_txn_id IS NOT NULL")).toBe(0);
  });

  it("every page's control carries the limits its field describes", async () => {
    const control = (page: string, name: string) => new RegExp(`<(?:input|textarea)[^>]*name="${name}"[^>]*>`).exec(page)?.[0] ?? "";
    const pages: [string, Record<string, { label: unknown; input?: object }>][] = [
      ["/settings", SETTING_FIELDS], ["/transactions", TXN_FIELDS], ["/categories", COA_FIELDS], ["/deadlines", DEADLINE_FIELDS], ["/rules", RULE_FIELDS],
    ];
    let seen = 0;
    for (const [path, fields] of pages) {
      const page = await html(path);
      for (const [name, f] of Object.entries(fields)) {
        // 調整's reason is on 交易明細
        if (!f.input || (path === "/transactions" && name === "reason")) continue;
        const tag = control(page, name);
        for (const [attr, v] of Object.entries(f.input)) {
          if (v === true) expect(tag, `${path} ${name}`).toMatch(new RegExp(` ${attr}(=""|[ />])`));
          else if (v === false || v === undefined) expect(tag, `${path} ${name}`).not.toMatch(new RegExp(` ${attr}(=|[ />])`));
          else expect(tag, `${path} ${name}`).toContain(`${attr}="${v}"`);
          seen++;
        }
      }
    }
    expect(seen).toBeGreaterThan(20);
    expect(UNLOCK_REASON.input).toEqual({ maxlength: 300, required: true });
  });
});
