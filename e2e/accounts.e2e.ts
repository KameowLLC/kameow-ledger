import { expect, test } from "@playwright/test";
import { stripeAccount } from "./d1";

test("the 帳戶 page shows a Stripe account as its own card, with the balance Stripe reports", async ({ page }) => {
  stripeAccount("acct_test_e2e", "Example Stripe");
  await page.goto("/accounts");
  const card = page.locator("article.acct-card", { hasText: "Example Stripe" });
  await expect(card).toBeVisible();
  await expect(card.locator(".chip").first()).toHaveText("Stripe");
  await expect(card).toContainText("來源Stripe");
  await expect(card).toContainText("Stripe 回報餘額$0.00");
  await card.getByRole("link", { name: "看這個帳戶的交易" }).click();
  await expect(page).toHaveURL(/\/transactions\?account=stripe_acct_test_e2e/);
});
