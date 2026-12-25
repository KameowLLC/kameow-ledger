import { expect, test } from "@playwright/test";
import { d1, stripeAccount, stripePayment } from "./d1";
import { saveSettings } from "./settings";

test("a change made through a form reads in Chinese in 紀錄", async ({ page }) => {
  await page.goto("/settings");
  const days = page.getByLabel("到期前幾天開始提醒", { exact: true });
  await days.fill("45");
  await saveSettings(page);
  await expect(days).toHaveValue("45");

  await page.goto("/activity?tab=ops");
  const entry = page.locator("tr", { hasText: "修改設定" });
  await expect(entry.getByText("到期前幾天開始提醒：30 → 45")).toBeVisible();
  await expect(entry).not.toContainText("reminder_days");
});

test("紀錄 lists a Stripe webhook event as Stripe's and links to the 交易 it wrote", async ({ page }) => {
  stripeAccount("acct_test_e2e_hook", "Example Stripe Hook");
  stripePayment("acct_test_e2e_hook", "e2e-hook", "2025-04-15", 1500, 74, "Example Term sponsorship");
  d1(
    "INSERT INTO webhook_events (id, event_type, resource_id, outcome, received_at, source) " +
      "VALUES ('evt_test_e2e_hook', 'charge.succeeded', 'txn_e2e-hook', 'ingested', strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 'stripe');",
  );
  await page.goto("/activity?tab=webhook");
  const row = page.locator("tr", { hasText: "Stripe：charge.succeeded" });
  await expect(row.getByRole("link", { name: "查看交易" })).toHaveAttribute("href", "/transactions/e2e-hook");
  await expect(row).not.toContainText("Mercury");
});
