import { beforeEach, describe, expect, it } from "vitest";
import { categoryFromForm, newCategoryFromForm } from "../src/categories";
import { deadlineFromForm } from "../src/deadlines";
import { createManualTxn, manualTxnFromForm } from "../src/ledger/write";
import { checkbox, optional, str } from "../src/lib/form";
import { getSettings, saveSettings, settingsFromForm } from "../src/settings";
import { count, db, freshDb } from "./helpers";

beforeEach(freshDb);

const SETTINGS_FORM = { large_amount: "5,000", confidence_threshold: "0.85", ai_trust_min_confirmed: "2", formation_date: "2024-05-20", reminder_days: "30", owner_names: "" };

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
});

describe("新增交易表單", () => {
  const ok = { account_id: "owner_paid", txn_date: "2026-03-05", amount: "1,234.5", direction: "out", payee: " Apple ", category_code: "1500", description: "", note: "筆電" };
  it.each([
    [{}, { amount_cents: -123450, payee: "Apple", description: null, note: "筆電" }],
    [{ direction: "in" }, { amount_cents: 123450 }],
    [{ amount: "$49" }, { amount_cents: -4900 }],
  ])("%j", (over, want) => {
    expect(manualTxnFromForm({ ...ok, ...over })).toMatchObject(want);
  });
  it.each([
    [{ amount: "abc" }, "金額格式不對"],
    [{ amount: "0" }, "金額格式不對"],
    [{ amount: "-5" }, "金額格式不對"],
    [{ txn_date: "2026/03/05" }, "txn_date"],
    // A day that does not exist: no report would have it, since its month is none
    [{ txn_date: "2025-13-01" }, "沒有這一天"],
    [{ txn_date: "2025-02-29" }, "沒有這一天"],
    // More than integer cents can hold
    [{ amount: "99999999999999999999" }, "金額格式不對"],
    [{ payee: "" }, "payee"],
  ])("擋下 %j", (over, msg) => {
    expect(() => manualTxnFromForm({ ...ok, ...over })).toThrow(msg);
  });
  it("日期不能是未來：不經過表單也擋", async () => {
    const input = manualTxnFromForm(ok);
    await expect(createManualTxn(db(), { ...input, txn_date: "2026-03-06" }, "2026-03-05")).rejects.toThrow("日期不能是未來");
    await createManualTxn(db(), input, "2026-03-05");
    expect(await count("transactions WHERE source = 'manual'")).toBe(1);
  });
});

describe("設定", () => {
  it("表單：金額、核取方塊沒送就不改、姓名一行一個", () => {
    const v = settingsFromForm({ ...SETTINGS_FORM, owner_names: "Jane\n\n  Lin \n", reminder_email: "1" });
    expect(v).toMatchObject({ large_amount_cents: 500000, owner_names: ["Jane", "Lin"], reminder_email: true, archive_email: undefined, theme: "system", email_mode: "attention" });
    expect(() => settingsFromForm({ ...SETTINGS_FORM, large_amount: "0" })).toThrow("大額門檻");
    expect(() => settingsFromForm({ ...SETTINGS_FORM, reminder_days: "200" })).toThrow();
    expect(settingsFromForm({ ...SETTINGS_FORM, formation_date: "" })).toMatchObject({ formation_date: "" });
    expect(() => settingsFromForm({ ...SETTINGS_FORM, formation_date: "2024-02-30" })).toThrow("沒有這一天");
  });

  it("儲存：成立日不能是未來、姓名最多 20 個；有改才重新檢查提醒事項", async () => {
    await expect(saveSettings(db(), { formation_date: "2026-04-01" }, { today: "2026-03-20" })).rejects.toThrow("成立日不能是未來");
    const names = Array.from({ length: 25 }, (_, i) => `N${i}`);
    await saveSettings(db(), { owner_names: names }, { today: "2026-03-20" });
    expect((await getSettings(db())).owner_names).toHaveLength(20);

    expect(await count("deadlines")).toBe(0);
    expect(await saveSettings(db(), { formation_date: "2024-05-20" }, { today: "2026-03-20" })).toEqual(["formation_date"]);
    expect(await count("deadlines WHERE kind != 'custom'")).toBeGreaterThan(0); // 改了成立日：產生內建期限
    expect(await saveSettings(db(), { formation_date: "2024-05-20" }, { today: "2026-03-20" })).toEqual([]);
  });
});

describe("提醒事項和會計科目表單", () => {
  it("提醒事項：沒選類別是其他；舊的每年重複核取方塊", () => {
    expect(deadlineFromForm({ title: "網域", due_date: "2026-04-01", note: "", repeat_months: "1", category: "renewal" })).toEqual({ title: "網域", due_date: "2026-04-01", note: null, repeat_months: 1, category: "renewal" });
    expect(deadlineFromForm({ title: "x", due_date: "2026-04-01", repeat_yearly: "1" })).toMatchObject({ repeat_months: 12, category: "other" });
    expect(() => deadlineFromForm({ title: "", due_date: "2026-04-01" })).toThrow();
    expect(() => deadlineFromForm({ title: "x", due_date: "2026-04-31" })).toThrow("沒有這一天");
    expect(() => deadlineFromForm({ title: "x", due_date: "2026-04-01", category: "subscription" })).toThrow();
  });

  it("會計科目：新增一律啟用；類型不對擋下", () => {
    expect(categoryFromForm({ name: " 雲端 ", description: "d", irs_ref: "", sort_order: "" })).toEqual({ name: "雲端", description: "d", irs_ref: null, always_review: false, active: false, sort_order: 0 });
    expect(newCategoryFromForm({ kind: "expense", code: "6230", name: "n", description: "d" })).toMatchObject({ code: "6230", kind: "expense", edit: { active: true } });
    expect(() => newCategoryFromForm({ kind: "nope", code: "6230" })).toThrow("類型不對");
  });
});
