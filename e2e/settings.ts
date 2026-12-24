import type { Page } from "@playwright/test";

/**
 * Presses the 設定 form's 儲存 and waits until the page has loaded again, which it does once the settings are saved: a page
 * opened before that is cut off by it.
 */
export async function saveSettings(page: Page) {
  const loaded = page.waitForEvent("load");
  await page.locator('form[action="/settings"]').getByRole("button", { name: "儲存", exact: true }).click();
  await loaded;
}
