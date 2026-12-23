import { expect, test } from "@playwright/test";
import { syncedUncategorized } from "./d1";

test("reopening a closed month brings its 還沒關帳 alert back to the overview at once", async ({ page, baseURL }) => {
  // A long-past month with one confirmed transaction: an owner-paid expense, the only kind the site adds by hand.
  const res = await page.request.post("/transactions", {
    headers: { Origin: new URL(baseURL!).origin },
    form: { account_id: "owner_paid", txn_date: "2025-03-10", amount: "12.00", direction: "out", payee: "Example Registry", category_code: "6200" },
    maxRedirects: 0,
  });
  expect(res.status()).toBe(303);

  await page.goto("/periods");
  const row = page.locator("#p-2025-03");
  await row.getByRole("button", { name: "關帳" }).click();
  await expect(row.getByText("已關帳")).toBeVisible();
  await page.goto("/");
  await expect(page.getByText("2025-03 還沒關帳")).toHaveCount(0);

  await page.goto("/periods");
  await row.locator('input[name="reason"]').fill("Accountant asked for a correction");
  await row.getByRole("button", { name: "解除" }).click();
  await expect(row.getByText("可以關帳")).toBeVisible();
  await page.goto("/");
  await expect(page.getByText(/2025-03 還沒關帳/)).toBeVisible();
});

test("the 關帳 page says up front what an open month still needs, or that it can be closed; 關帳 is disabled on a month it would refuse", async ({ page, baseURL }) => {
  const add = (txn_date: string) =>
    page.request.post("/transactions", {
      headers: { Origin: new URL(baseURL!).origin },
      form: { account_id: "owner_paid", txn_date, amount: "8.00", direction: "out", payee: "Example Supplies", category_code: "6200" },
      maxRedirects: 0,
    });
  // 2025-05 is done; 2025-06 has a 交易 still 待分類 (9999), which also leaves it 待確認.
  expect((await add("2025-05-12")).status()).toBe(303);
  syncedUncategorized("e2e-june-supplies", "2025-06-12", "Example Supplies", -800);

  await page.goto("/periods");
  const may = page.locator("#p-2025-05");
  const june = page.locator("#p-2025-06");
  await expect(may.getByText("可以關帳")).toBeVisible();
  await expect(may.getByRole("button", { name: "關帳" })).toBeEnabled();
  await expect(june.getByText("還有 1 筆待確認的交易")).toBeVisible();
  await expect(june.getByText("還有 1 筆待分類的交易")).toBeVisible();
  await expect(june.getByText("可以關帳")).toHaveCount(0);
  const closeJune = june.getByRole("button", { name: "關帳" });
  await expect(closeJune).toBeDisabled();
  await expect(closeJune).toHaveAttribute("title", "還有 1 筆待確認的交易；還有 1 筆待分類的交易");

  // The page goes stale: 2025-05 gets a 交易 still 待分類 after the page said it could be closed. 關帳 on it is still
  // refused, with every reason.
  syncedUncategorized("e2e-may-supplies", "2025-05-20", "Example Supplies", -800);
  await may.getByRole("button", { name: "關帳" }).click();
  const refusal = page.locator(".alert.error", { hasText: "2025-05 不能關帳" });
  await expect(refusal.getByRole("listitem")).toHaveText(["還有 1 筆待確認的交易", "還有 1 筆待分類的交易"]);
  await expect(may.getByText("未關帳")).toBeVisible();
});
