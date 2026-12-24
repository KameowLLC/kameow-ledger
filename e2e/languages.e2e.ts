import { expect, test, type Page } from "@playwright/test";
import { d1 } from "./d1";

// The language switch in the sidebar. What the pages say in each language is the unit tests' (test/languages.test.ts).

const HTML = { "zh-Hant": "繁體中文", en: "English" } as const;
const languages = (page: Page) => page.locator("aside .lang select");

/** Chooses a language and waits until the page has loaded again in it */
async function choose(page: Page, lang: keyof typeof HTML) {
  const loaded = page.waitForEvent("load");
  await languages(page).selectOption({ label: HTML[lang] });
  await loaded;
  await expect(page.locator("html")).toHaveAttribute("lang", lang);
}

// It is one setting for the whole site, and the other tests read the pages in Chinese
test.afterEach(async ({ page }) => {
  await page.unrouteAll();
  await page.goto("/settings");
  if ((await page.locator("html").getAttribute("lang")) !== "zh-Hant") await choose(page, "zh-Hant");
});

test("the switch opens the same page in the language chosen, with its filter, and every page after it", async ({ page }) => {
  await page.goto("/transactions?direction=out&q=no+such+payee");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("交易");
  await expect(page.getByRole("combobox", { name: "語言" })).toHaveValue("zh-Hant");
  await choose(page, "en");
  await expect(page).toHaveURL(/\/transactions\?direction=out&q=no\+such\+payee$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Transactions");
  await expect(page.locator("form.filters").getByLabel("Direction", { exact: true })).toHaveValue("out");

  await page.reload();
  await expect(page.getByRole("combobox", { name: "Language" })).toHaveValue("en");
  const nav = page.getByRole("navigation", { name: "Main menu" });
  const names = ["Overview", "AI command", "Transactions", "Review", "Reports", "Reconciliation", "Closing", "Reminders", "Categories", "Rules", "Accounts", "Settings", "Activity"];
  await expect(nav.getByRole("link")).toHaveText(names);
  for (const name of names) {
    await nav.getByRole("link", { name, exact: true }).click();
    await expect(nav.getByRole("link", { name, exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(languages(page)).toBeVisible();
  }

  await choose(page, "zh-Hant");
  await expect(page).toHaveURL(/\/activity$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("紀錄");
});

test("a form says in the language chosen why it was refused, and that it got no answer", async ({ page }) => {
  await page.goto("/settings");
  await choose(page, "en");
  const form = page.locator('form[action="/settings"]');
  const save = form.getByRole("button", { name: "Save", exact: true });
  await form.locator('input[name="confidence_threshold"]').fill("85");
  await save.click();
  await expect(form.getByRole("alert")).toHaveText("AI confidence threshold must be a number from 0 to 1");
  await page.route("**/settings", (r) => (r.request().method() === "POST" ? r.abort() : r.continue()));
  await save.click();
  await expect(form.getByRole("alert")).toHaveText(/^No answer/);
});

test("a language that could not be saved is not shown as chosen", async ({ page }) => {
  await page.goto("/reports");
  await page.route("**/language", (r) => r.abort());
  await languages(page).selectOption("en");
  await expect(page.locator("aside .lang").getByRole("alert")).toHaveText(/^沒有收到回應/);
  await expect(languages(page)).toHaveValue("zh-Hant");
});

test("on a phone the switch stays in view beside the pages", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/deadlines");
  await expect(languages(page)).toBeInViewport({ ratio: 1 });
  await choose(page, "en");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Reminders");
  await expect(languages(page)).toBeInViewport({ ratio: 1 });
});

test("on a phone the longest answer to a webhook is not cut", async ({ page }) => {
  d1("INSERT INTO webhook_events (id, event_type, outcome, received_at, source) VALUES ('local:e2e-lang', 'no_secret', '200 Stripe webhook 還沒設定密鑰，事件沒有處理', '2026-03-10T10:00:00Z', 'stripe')");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/activity?tab=webhook");
  await choose(page, "en");
  const answer = page.getByText("200 No Stripe webhook secret is set, so the event was not processed");
  await answer.scrollIntoViewIfNeeded();
  await expect(answer).toBeInViewport({ ratio: 1 });
});
