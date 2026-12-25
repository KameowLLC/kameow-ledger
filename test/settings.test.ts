import { beforeEach, describe, expect, it } from "vitest";
import { auditHistory, changeLines } from "../src/lib/audit";
import { DEFAULT_SETTINGS, getSettings, saveSettings, type Settings } from "../src/settings";
import { count, db, freshDb, html, post } from "./helpers";

beforeEach(freshDb);

const save = (patch: Partial<Settings>) => saveSettings(db(), patch, { today: "2026-03-20" });

describe("讀設定", () => {
  it("沒存過的設定是預設值", async () => {
    expect(await getSettings(db())).toEqual(DEFAULT_SETTINGS);
  });
});

describe("儲存設定", () => {
  it("只寫入有變的欄位，紀錄只列有變的；沒變就什麼都不寫", async () => {
    expect(await save({ theme: "dark", company_name: "Acme LLC", reminder_days: 30, email_mode: "attention" })).toEqual(["theme", "company_name"]);
    expect(await getSettings(db())).toMatchObject({ theme: "dark", company_name: "Acme LLC", reminder_days: 30 });
    expect(await count("settings")).toBe(2); // 和預設值一樣的不寫
    const [h] = await auditHistory(db(), "settings", "settings");
    expect(h.actor).toBe("user");
    expect([JSON.parse(h.before_json!), JSON.parse(h.after_json!)]).toEqual([{ theme: "system", company_name: "" }, { theme: "dark", company_name: "Acme LLC" }]);
    expect(await save({ theme: "dark", owner_names: [] })).toEqual([]);
    expect(await count("audit_log")).toBe(1);
  });

  it("沒給的欄位（undefined）不動；陣列內容有變才算變", async () => {
    await save({ owner_names: ["Wang"], reminder_email: false });
    expect(await save({ owner_names: ["Wang"], reminder_email: undefined })).toEqual([]);
    expect((await getSettings(db())).reminder_email).toBe(false);
    expect(await save({ owner_names: ["Wang", "Lee"] })).toEqual(["owner_names"]);
  });
});

describe("設定頁：the two settings of 待確認 (ADR 0009)", () => {
  const UNSURE = "AI 的分類一律等你確認；信心度低於這個的，待確認頁標成「AI 沒把握」，排在最前面";
  const PRECHECK = "同一個對象有這麼多筆你確認過、分類相同的交易時，待確認頁預先勾選（0 表示不預先勾選）";

  it("when the owner opens 設定, then the two labels say what the settings now do, and nothing says the AI passes on its own", async () => {
    const page = await html("/settings");
    // A short label, and what the setting does under it
    expect(page).toContain(`<label for="settings-confidence_threshold">AI 信心度門檻（0 到 1）</label><div class="small muted" id="settings-confidence_threshold-help">${UNSURE}</div>`);
    expect(page).toContain(`<label for="settings-ai_trust_min_confirmed">確認幾筆後預先勾選「這個對象以後都這樣分」</label><div class="small muted" id="settings-ai_trust_min_confirmed-help">${PRECHECK}</div>`);
    expect(page).not.toMatch(/自動過關|自動通過/);
  });

  it("when the owner saves them, then each value is still checked, and 紀錄 reads the change under the new names", async () => {
    const form = { large_amount: "5000", confidence_threshold: "0.7", ai_trust_min_confirmed: "3" };
    expect((await post("/settings", form)).status).toBe(303);
    expect(await getSettings(db())).toMatchObject({ confidence_threshold: 0.7, ai_trust_min_confirmed: 3 });
    const bad = [{ confidence_threshold: "1.5" }, { confidence_threshold: "-0.1" }, { confidence_threshold: "x" }, { ai_trust_min_confirmed: "21" }, { ai_trust_min_confirmed: "-1" }, { ai_trust_min_confirmed: "1.5" }];
    for (const b of bad) expect((await post("/settings", { ...form, ...b })).status, JSON.stringify(b)).toBe(400);
    expect(await getSettings(db())).toMatchObject({ confidence_threshold: 0.7, ai_trust_min_confirmed: 3 });
    const [h] = await auditHistory(db(), "settings", "settings");
    expect(changeLines(h)).toEqual(["「AI 沒把握」的信心度門檻：0.85 → 0.7", "預先勾選「這個對象以後都這樣分」的確認筆數：2 → 3"]);
  });
});
