import { beforeEach, describe, expect, it } from "vitest";
import { createCategory, updateCategory, type Category, type CategoryEdit } from "../src/categories";
import { upsertSourceTxn, updateTxnByUser } from "../src/ledger/write";
import { NO_CONDITIONS } from "../src/rule-conditions";
import { saveRule } from "../src/rules";
import { UNCATEGORIZED } from "../src/category-roles";
import { FIXED, TREASURY_FIXED } from "../src/classify/fixed";
import { count, db, freshDb, html, one, post, src } from "./helpers";

beforeEach(freshDb);

const edit = (over: Partial<CategoryEdit> = {}): CategoryEdit => ({ name: "軟體與雲端服務", description: "SaaS 訂閱、雲端主機。", irs_ref: "Schedule C Part V", always_review: false, active: true, sort_order: 330, ...over });

/** One 會計科目's row on the 會計科目 page, edit form included. */
const pageRow = (page: string, code: string) => page.match(new RegExp(`<tr id="cat-${code}"[\\s\\S]*?</tr>`))?.[0] ?? "";

describe("固定對應", () => {
  it("when the 分類 engine files transactions under a 會計科目 on its own, then that 會計科目 cannot be deactivated, on save or on the page", async () => {
    // A Treasury type not in the table, and no 規則 for it, waits on 待分類 (test/mercury.test.ts syncs one).
    const targets = new Set([...Object.values(FIXED), ...Object.values(TREASURY_FIXED), UNCATEGORIZED]);
    expect(targets.size).toBeGreaterThan(1);
    const page = await html("/categories");
    for (const code of targets) {
      const cat = (await one<Category>("SELECT * FROM categories WHERE code = ?", code))!;
      await expect(updateCategory(db(), code, edit({ name: cat.name, description: cat.description, always_review: !!cat.always_review, active: false })), code).rejects.toThrow("系統會自動用到");
      expect(pageRow(page, code), code).toContain("不能停用");
    }
    expect(pageRow(page, "3000")).toContain("不能停用");
    expect(pageRow(page, "6200")).toContain('name="active"');
    expect(pageRow(page, "6200")).not.toContain("不能停用");
  });
});

describe("修改分類", () => {
  it("改名稱和說明，修改紀錄只記有變的欄位", async () => {
    await updateCategory(db(), "6200", edit({ name: "SaaS", description: "新說明" }));
    expect(await one("SELECT name, description, kind FROM categories WHERE code = '6200'")).toEqual({ name: "SaaS", description: "新說明", kind: "expense" });
    const a = await one<{ before_json: string; after_json: string }>("SELECT before_json, after_json FROM audit_log WHERE entity = 'category' AND entity_id = '6200'");
    expect(Object.keys(JSON.parse(a!.after_json)).sort()).toEqual(["description", "name"]);
    await updateCategory(db(), "6200", edit({ name: "SaaS", description: "新說明" })); // 沒變就不記
    expect(await count("audit_log WHERE entity = 'category'")).toBe(1);
  });

  it("停用後舊交易保留原分類；系統分類、5472 分類、還有規則在用的分類不能停用", async () => {
    const t = await upsertSourceTxn(db(), src());
    await updateTxnByUser(db(), t.id, { category_code: "6120" });
    await updateCategory(db(), "6120", edit({ name: "業務餐費", description: "餐費", active: false }));
    expect(await one("SELECT category_code FROM transactions WHERE id = ?", t.id)).toEqual({ category_code: "6120" });

    await expect(updateCategory(db(), "8000", edit({ name: "內部轉帳", description: "x", active: false }))).rejects.toThrow("系統");
    await expect(updateCategory(db(), "3000", edit({ name: "股東注資", description: "x", active: false }))).rejects.toThrow("5472");
    await saveRule(db(), { ...NO_CONDITIONS, priority: 100, payee_type: "equals", payee_value: "GITHUB", direction: "out", amount_max_cents: 5000, category_code: "6200", auto_confirm: 1 });
    // The whole 規則, 方向 and 金額範圍 included.
    await expect(updateCategory(db(), "6200", edit({ active: false }))).rejects.toThrow("（對象等於「GITHUB」，且 方向是流出，且 金額不超過 $50.00）");
    await expect(updateCategory(db(), "9999", edit({ name: "待分類", description: "x", always_review: false }))).rejects.toThrow("人工確認");
    await expect(updateCategory(db(), "6200", edit({ name: "" }))).rejects.toThrow("名稱");
    await expect(updateCategory(db(), "0000", edit())).rejects.toThrow("找不到");
  });

  it("6065 小額設備可以啟用", async () => {
    await updateCategory(db(), "6065", edit({ name: "小額設備", description: "低於門檻的設備", always_review: true, active: true }));
    expect(await one("SELECT active FROM categories WHERE code = '6065'")).toEqual({ active: 1 });
  });
});

describe("新增分類", () => {
  it("代碼要符合類型的開頭；不能重複；新增後可以用", async () => {
    await createCategory(db(), "6220", "expense", edit({ name: "線上課程", description: "業務相關的課程和教材" }));
    expect(await one("SELECT kind, active, is_5472 FROM categories WHERE code = '6220'")).toEqual({ kind: "expense", active: 1, is_5472: 0 });
    const t = await upsertSourceTxn(db(), src());
    await updateTxnByUser(db(), t.id, { category_code: "6220" });

    await expect(createCategory(db(), "6220", "expense", edit())).rejects.toThrow("已經有了");
    await expect(createCategory(db(), "4220", "expense", edit())).rejects.toThrow("5、6、7 開頭");
    await expect(createCategory(db(), "6300", "income", edit())).rejects.toThrow("4 開頭");
    await expect(createCategory(db(), "12", "asset", edit())).rejects.toThrow("4 位數");
    await expect(createCategory(db(), "3500", "equity" as never, edit())).rejects.toThrow("類型");
  });
});

describe("網頁", () => {

  it("列出分類和使用筆數；表單新增和修改；錯誤回 400", async () => {
    await upsertSourceTxn(db(), src());
    const page = await html("/categories");
    expect(page).toContain("軟體與雲端服務");
    expect(page).toContain("不能停用");
    expect(page).toContain("會計科目");
    const expenses = await html("/categories?kind=expense");
    expect(expenses).toContain("軟體與雲端服務");
    expect(expenses).toContain("借方");
    expect(expenses).not.toContain("股東注資");
    expect(await html("/categories?kind=equity")).toContain("股東注資");
    expect(await html("/rules")).toContain('href="/categories"');

    const created = await post("/categories", { kind: "income", code: "4100", name: "x", description: "y" });
    expect(created.status).toBe(409);
    expect((await post("/categories", { kind: "income", code: "4300", name: "授權收入", description: "軟體授權費", sort_order: "115" })).status).toBe(303);
    expect(await one("SELECT name, active FROM categories WHERE code = '4300'")).toEqual({ name: "授權收入", active: 1 });

    // 沒勾「啟用」= 停用；系統分類用 hidden 欄位維持啟用
    expect((await post("/categories/4300", { name: "授權收入", description: "軟體授權費", sort_order: "115" })).status).toBe(303);
    expect(await one("SELECT active FROM categories WHERE code = '4300'")).toEqual({ active: 0 });
    expect((await post("/categories/8000", { name: "內部轉帳", description: "互轉", sort_order: "400", active: "1" })).status).toBe(303);
    expect(await one("SELECT description, active FROM categories WHERE code = '8000'")).toEqual({ description: "互轉", active: 1 });
    expect((await post("/categories/6200", { name: "", description: "x", active: "1" })).status).toBe(400);
  });
});

describe("借貸方向", () => {
  it("資產、費用在借方，權益、收入在貸方，抵減科目相反，轉帳和待分類沒有方向", async () => {
    const { normalSide } = await import("../src/categories");
    expect(normalSide({ code: "1500", kind: "asset" })).toBe("debit");
    expect(normalSide({ code: "6200", kind: "expense" })).toBe("debit");
    expect(normalSide({ code: "3000", kind: "equity" })).toBe("credit");
    expect(normalSide({ code: "3200", kind: "equity" })).toBe("credit");
    expect(normalSide({ code: "4000", kind: "income" })).toBe("credit");
    expect(normalSide({ code: "3100", kind: "equity" })).toBe("debit");
    expect(normalSide({ code: "3300", kind: "equity" })).toBe("debit");
    expect(normalSide({ code: "4100", kind: "income" })).toBe("debit");
    expect(normalSide({ code: "4970", kind: "income" })).toBeNull();
    expect(normalSide({ code: "8000", kind: "transfer" })).toBeNull();
    expect(normalSide({ code: "9999", kind: "suspense" })).toBeNull();
  });
});
