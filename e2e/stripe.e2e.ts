import { expect, test } from "@playwright/test";
import { stripeAccount, stripeDepositToAdjust, stripePayment } from "./d1";

test("a Stripe payment's 交易明細 shows its products, its amounts and a link to the payment in Stripe's dashboard", async ({ page }) => {
  stripeAccount("acct_test_e2e_pay", "Example Stripe Sales");
  stripePayment("acct_test_e2e_pay", "e2e-sponsor", "2025-04-14", 2000, 88, "Example Term sponsorship");
  await page.goto("/transactions/e2e-sponsor");
  const panel = page.locator(".panel", { hasText: "Stripe 資料" });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Example Term sponsorship");
  await expect(panel).toContainText("$20.00");
  await expect(panel).toContainText("-$0.88");
  await expect(panel.getByRole("link", { name: /在 Stripe 開啟/ })).toHaveAttribute("href", "https://dashboard.stripe.com/test/payments/ch_e2e-sponsor");

  // The fee is its own 交易 in the same account, filed under 6020
  await page.goto("/transactions/e2e-sponsor-fee");
  await expect(page.locator("dl.kv dd", { hasText: "6020" }).first()).toContainText("6020");
  await expect(page.locator(".panel", { hasText: "Stripe 資料" })).toContainText("charge");
});

test("a Stripe deposit filed as income in a closed month: its page proposes the 調整 to 8000, and confirming it records the 調整", async ({ page }) => {
  stripeDepositToAdjust("e2e-stripe-deposit", "2024-11-12", 1912);
  await page.goto("/transactions/e2e-stripe-deposit");
  const proposal = page.locator("form.panel", { hasText: "建議調整為 8000" });
  await expect(proposal).toBeVisible();
  await expect(proposal.getByLabel("原因")).toHaveValue(/Stripe 撥款/);
  await proposal.getByRole("button", { name: "確認調整為 8000" }).click();
  await expect(page.locator("dl.kv").first()).toContainText("已調整為 8000");
  await expect(page.locator("form.panel", { hasText: "建議調整為 8000" })).toHaveCount(0);
});
