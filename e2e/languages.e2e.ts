import { expect, test, type Page } from "@playwright/test";
import { LANGS, type Lang } from "../src/i18n";
import { aiProposals, aiSuggested, d1, syncedFiled } from "./d1";

// The language switch in the sidebar, and whether every language has room on the pages. What they say in each is the unit
// tests' (test/languages.test.ts, test/translations.test.mjs).

const languages = (page: Page) => page.locator("aside .lang select");

/** Chooses a language and waits until the page has loaded again in it */
async function choose(page: Page, lang: Lang) {
  const loaded = page.waitForEvent("load");
  await languages(page).selectOption({ label: LANGS[lang] });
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
  const names = ["Overview", "AI assistant", "Transactions", "Review", "Reports", "Reconciliation", "Month-end close", "Reminders", "Categories", "Rules", "Accounts", "Settings", "Activity"];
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
  await expect(form.getByRole("alert")).toHaveText(/^There was no response/);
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

const WIDER = "(wider than the screen)";
/** The words a page has no room for: a page's entry, a tab or a button on two lines, a choice that a closed list cuts off,
 *  and a page wider than the screen */
const withoutRoom = (wider: string) => {
  const twoLines = (el: Element) => {
    const words = document.createRange();
    words.selectNodeContents(el);
    const lines = [...words.getClientRects()].filter((line) => line.width > 1);
    return lines.some((a) => lines.some((b) => b.top >= a.bottom - 1));
  };
  const cutOff = (list: HTMLSelectElement) => {
    const alone = list.cloneNode(false) as HTMLSelectElement;
    alone.append(list.selectedOptions[0]!.cloneNode(true));
    alone.style.cssText = "position: absolute; visibility: hidden; width: auto; min-width: 0; max-width: none";
    list.after(alone);
    const needs = alone.offsetWidth;
    alone.remove();
    return needs > list.offsetWidth;
  };
  const found = [...document.querySelectorAll("aside nav a, .tabs a, main button, main a.btn")].filter(twoLines).map((el) => el.textContent!.trim());
  const lists = [...document.querySelectorAll("main select")] as HTMLSelectElement[];
  found.push(...lists.filter((list) => list.checkVisibility() && list.selectedOptions[0] && cutOff(list)).map((list) => list.selectedOptions[0]!.textContent!.trim()));
  return document.documentElement.scrollWidth > innerWidth ? [...found, wider] : found;
};

// The words of one language are twice as long as another's
test("every language has room on every page, on a computer and on a phone", async ({ page }) => {
  test.setTimeout(240_000);
  aiSuggested("e2e-lang-review", "2024-07-05", "Example Language Review", -700, "6060", 0.4);
  syncedFiled("e2e-lang-month", "2024-08-05", -4900, "6200", null, { payee: "Example Language Month" });
  aiProposals("e2e-lang", [{ kind: "owner_paid", account_id: "owner_paid", txn_date: "2024-08-06", amount_cents: 4200, payee: "Example Language Shop", category_code: "6200", description: null, file: null }]);
  const pages = [
    "/", "/command", "/command/e2e-lang", "/transactions?new=1", "/transactions?direction=out", "/transactions/e2e-lang-review", "/transactions/e2e-lang-month", "/review", "/reports", "/reconciliation",
    "/periods", "/deadlines", "/deadlines?new=1", "/categories?new=1", "/rules?new=1", "/accounts", "/settings", "/activity",
  ];
  const found: string[] = [];
  for (const lang of Object.keys(LANGS) as Lang[]) {
    await page.goto("/settings");
    if (lang !== "zh-Hant") await choose(page, lang);
    for (const path of pages) {
      await page.goto(path);
      for (const width of [1280, 390, 360]) {
        await page.setViewportSize({ width, height: 844 });
        // On the narrowest phones a long button may take two lines, but the page still fits
        const words = (await page.evaluate(withoutRoom, WIDER)).filter((w) => width > 360 || w === WIDER);
        found.push(...words.map((w) => `${lang} ${path} at ${width} px: ${w}`));
      }
    }
  }
  expect(found).toEqual([]);
});
