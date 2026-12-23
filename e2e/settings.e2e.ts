import { expect, test, type Page } from "@playwright/test";

/**
 * Presses the 設定 form's 儲存 and waits until the page it redirects to has loaded: the form answers 303, so the setting
 * is written once that answer arrives, and a reload while the redirect is still loading can find no page to reload.
 */
async function save(page: Page) {
  const saved = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/settings");
  const back = page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === "/settings");
  await page.locator('form[action="/settings"]').getByRole("button", { name: "儲存", exact: true }).click();
  expect((await saved).status()).toBe(303);
  await back;
  await page.waitForLoadState();
}

test("設定 offers Claude or OpenAI as the primary AI, for the AI 指令 too, and the choice survives a reload", async ({ page }) => {
  await page.goto("/settings");
  // One choice for every AI use: the AI 指令 is no longer Claude's whatever the setting
  const provider = page.getByLabel("AI 分類、偵測續約和 AI 指令用哪一家的 AI", { exact: true });
  await expect(page.getByText("AI 指令一律用 Claude")).toHaveCount(0);
  await expect(provider.locator("option")).toHaveText(["Claude（Anthropic）", "OpenAI"]);
  await expect(provider).toHaveValue("claude");

  await provider.selectOption("openai");
  await save(page);
  await expect(page).toHaveURL(/\/settings$/);
  await page.reload();
  await expect(provider).toHaveValue("openai");

  // Back to the default, so the other tests see the ledger as it starts
  await provider.selectOption("claude");
  await save(page);
  await page.reload();
  await expect(provider).toHaveValue("claude");
});

test("the weekly backup mail is on by default, can be switched off, and stays off after a reload", async ({ page }) => {
  await page.goto("/settings");
  const box = () => page.locator('input[type="checkbox"][name="backup_email"]');
  await expect(box()).toBeChecked();
  await box().uncheck();
  await save(page);

  await page.reload();
  await expect(box()).not.toBeChecked();
  // The other mail switches were not touched.
  await expect(page.locator('input[type="checkbox"][name="archive_email"]')).toBeChecked();
});
