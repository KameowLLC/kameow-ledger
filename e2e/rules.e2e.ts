import { expect, test } from "@playwright/test";
import { stripeAccount, stripePayment } from "./d1";

const WHOLE = "對象包含「E2E PAYEE」，且 方向是流出，且 金額不超過 $50.00";

test("a 規則 reads whole where the owner meets it: the list, the 會計科目 refusal, 紀錄 and the delete confirmation", async ({ page }) => {
  await page.goto("/rules");
  await page.getByRole("button", { name: "＋ 新增規則" }).click();
  const add = page.getByRole("dialog");
  await add.getByLabel("對象", { exact: true }).fill("e2e payee");
  await add.locator('select[name="direction"]').selectOption("out");
  await add.locator('input[name="amount_max"]').fill("50");
  await add.locator('select[name="category_code"]').selectOption("6200");
  await add.getByRole("button", { name: "新增", exact: true }).click();

  const row = page.locator("tr", { hasText: "E2E PAYEE" });
  await expect(row).toContainText(WHOLE);

  // Deactivating the 會計科目 the 規則 uses is refused, naming the whole 規則.
  await page.goto("/categories");
  const cat = page.locator("#cat-6200");
  await cat.getByText("編輯").click();
  await cat.locator('input[name="active"]').uncheck();
  await cat.getByRole("button", { name: "儲存" }).click();
  await expect(page.locator("body")).toContainText(`還有 1 條啟用中的規則用這個分類（${WHOLE}），先停用或改掉規則`);

  // 紀錄 shows a change of an amount bound under its name.
  await page.goto("/rules");
  await row.getByRole("button", { name: "編輯" }).click();
  const edit = page.getByRole("dialog");
  await edit.locator('input[name="amount_max"]').fill("60");
  await edit.getByRole("button", { name: "儲存" }).click();
  await expect(row).toContainText("金額不超過 $60.00");
  await page.goto("/activity?tab=ops");
  await expect(page.getByText("金額上限：$50.00 → $60.00")).toBeVisible();

  await page.goto("/rules");
  await row.getByRole("button", { name: "編輯" }).click();
  let asked = "";
  page.once("dialog", (d) => {
    asked = d.message();
    void d.accept();
  });
  await page.getByRole("dialog").getByRole("button", { name: "刪除這條規則" }).click();
  await expect(row).toHaveCount(0);
  expect(asked).toBe("確定刪除「對象包含「E2E PAYEE」，且 方向是流出，且 金額不超過 $60.00」這條規則？已經分好的交易不會變。");
});

test("停用 on a page left open turns off what another tab turned off already, and its 編輯 says what changed", async ({ page, context }) => {
  await page.goto("/rules");
  await page.getByRole("button", { name: "＋ 新增規則" }).click();
  const add = page.getByRole("dialog");
  await add.getByLabel("對象", { exact: true }).fill("e2e two tabs");
  await add.locator('select[name="category_code"]').selectOption("6200");
  await add.getByRole("button", { name: "新增", exact: true }).click();
  const row = page.locator("tr", { hasText: "E2E TWO TABS" });
  await expect(row).toBeVisible();
  const [left, leftEditing] = [await context.newPage(), await context.newPage()];
  for (const p of [left, leftEditing]) await p.goto("/rules");

  await row.getByRole("button", { name: "停用" }).click();
  await expect(row.getByRole("button", { name: "啟用" })).toBeVisible();

  const there = left.locator("tr", { hasText: "E2E TWO TABS" });
  await there.getByRole("button", { name: "停用" }).click();
  await expect(there.getByRole("button", { name: "啟用" })).toBeVisible();

  await leftEditing.locator("tr", { hasText: "E2E TWO TABS" }).getByRole("button", { name: "編輯" }).click();
  const edit = leftEditing.getByRole("dialog");
  await edit.locator('input[name="priority"]').fill("50");
  await edit.getByRole("button", { name: "儲存" }).click();
  await expect(edit.getByRole("alert")).toHaveText("這條規則剛剛有變動（啟用：是 → 否），沒有寫入，請重新整理再看一次");
  await expect(edit.locator('input[name="priority"]')).toHaveValue("50");
});

test("the 規則 form offers 「Stripe 商品」, the products synced so far by name, and saves a 規則 with one", async ({ page }) => {
  stripeAccount("acct_test_e2e_rule", "Example Stripe Shop");
  stripePayment("acct_test_e2e_rule", "e2e-rule-tee", "2025-06-16", 2500, 103, "Example Rule Tee");
  await page.goto("/rules");
  await page.getByRole("button", { name: "＋ 新增規則" }).click();
  const add = page.getByRole("dialog");
  await add.getByLabel("Stripe 商品（商品改名也認得）").selectOption({ label: "Example Rule Tee（1 筆）" });
  await expect(add.getByLabel("Stripe 商品（商品改名也認得）")).toHaveValue("prod_e2e-rule-tee");
  await add.locator('select[name="category_code"]').selectOption("4000");
  await add.getByRole("button", { name: "新增", exact: true }).click();
  await expect(page.locator("tr", { hasText: "Stripe 商品是「Example Rule Tee」" })).toContainText("4000");
});
