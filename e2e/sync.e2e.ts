import { expect, test } from "@playwright/test";
import { d1 } from "./d1";

test("立刻同步's progress shows every source together: what was read, and the source that failed under it", async ({ page }) => {
  // A finished background sync whose Stripe source failed while Mercury read its accounts (the e2e server has no bank)
  d1(
    "INSERT INTO sync_requests (id, started_at, finished_at, status, attempt, alive_at, round, inserted, updated, accounts, pending_accounts, sync_error) " +
      "VALUES ('e2e-sync-round', '2025-04-15T15:00:00Z', '2025-04-15T15:01:00Z', 'done', 'e2e-sync-round', '2025-04-15T15:01:00Z', 1, 3, 0, 2, 0, " +
      "'Stripe 同步失敗：讀 Stripe 帳戶「Example Stripe」時，Stripe API 回應 401');",
  );
  await page.goto("/sync/e2e-sync-round");
  await expect(page.getByRole("progressbar", { name: "同步" })).toBeVisible();
  await expect(page.getByText("完成・新增 3 筆、更新 0 筆")).toBeVisible();
  await expect(page.getByText("Stripe 同步失敗：讀 Stripe 帳戶「Example Stripe」時，Stripe API 回應 401")).toBeVisible();
  await expect(page.getByText("Mercury 同步")).toHaveCount(0);
});

test("上次同步 on 總覽 reads the sources a round has: without STRIPE_ACCOUNTS an old Stripe failure does not count", async ({ page }) => {
  d1(
    "INSERT INTO sync_runs (id, job, started_at, finished_at, status, error) VALUES " +
      "('e2e-round-s', 'stripe_sync', '2025-04-14T12:00:00Z', '2025-04-14T12:00:30Z', 'failed', 'HTTP 401'), " +
      "('e2e-round-m', 'mercury_sync', '2025-04-14T12:01:00Z', '2025-04-14T12:02:00Z', 'ok', NULL);",
  );
  await page.goto("/");
  await expect(page.locator(".kvl div", { hasText: "上次同步" })).toContainText("2025-04-14（成功）");
});
