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

// Letters as wide as those of any usual font, and as wide wherever this runs: Verdana on a Mac and on Windows, DejaVu Sans
// on Linux. In the font each computer has for itself, a word that has room on one has none on another
const WIDE_LETTERS = 'Verdana, "DejaVu Sans"';

/**
 * What a page has no room for. `words`: a page's entry or a tab on two lines, a button on two lines though the page has
 * room for it on one, and the page itself when it is wider than the screen. `choices`: what a closed list cuts off.
 */
const withoutRoom = (letters: string) => {
  document.documentElement.style.setProperty("--sans", letters);
  const twoLines = (el: Element) => {
    const words = document.createRange();
    words.selectNodeContents(el);
    const lines = [...words.getClientRects()].filter((line) => line.width > 1);
    return lines.some((a) => lines.some((b) => b.top >= a.bottom - 1));
  };
  /** How wide it is beside nothing, on one line; a list with only the choice it shows */
  const needs = (el: HTMLElement) => {
    const alone = el.cloneNode(!(el instanceof HTMLSelectElement)) as HTMLElement;
    if (el instanceof HTMLSelectElement) alone.append(el.selectedOptions[0]!.cloneNode(true));
    alone.style.cssText = "position: absolute; visibility: hidden; width: auto; min-width: 0; max-width: none; white-space: nowrap";
    el.after(alone);
    const width = alone.offsetWidth;
    alone.remove();
    return width;
  };
  const seen = <E extends HTMLElement>(selector: string) => [...document.querySelectorAll<E>(selector)].filter((el) => el.checkVisibility());
  const main = document.querySelector("main")!, { paddingLeft, paddingRight } = getComputedStyle(main);
  const line = main.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
  const onTwo = [...seen("aside nav a, .tabs a").filter(twoLines), ...seen("main button, main a.btn").filter((el) => twoLines(el) && needs(el) <= line)];
  return {
    words: [...onTwo.map((el) => el.textContent!.trim()), ...(document.documentElement.scrollWidth > innerWidth ? ["(wider than the screen)"] : [])],
    choices: seen<HTMLSelectElement>("main select").filter((list) => list.selectedOptions[0] && needs(list) > list.offsetWidth).map((list) => list.selectedOptions[0]!.textContent!.trim()),
  };
};

// The words of one language are twice as long as another's
test("every language has room on every page, on a computer and on a phone", async ({ page }) => {
  test.setTimeout(240_000);
  aiSuggested("e2e-lang-review", "2024-07-05", "Example Language Review", -700, "6060", 0.4);
  syncedFiled("e2e-lang-month", "2024-08-05", -4900, "6200", null, { payee: "Example Language Month" });
  aiProposals("e2e-lang", [{ kind: "owner_paid", account_id: "owner_paid", txn_date: "2024-08-06", amount_cents: 4200, payee: "Example Language Shop", category_code: "6200", description: null, file: null }], [
    { name: "example-language-shop-invoice-of-august.pdf", type: "application/pdf", data: new TextEncoder().encode("%PDF-1.7\n") },
  ]);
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
        const { words, choices } = await page.evaluate(withoutRoom, WIDE_LETTERS);
        // On the narrowest phones a closed list may cut off the long name of a 會計科目
        found.push(...[...words, ...(width > 360 ? choices : [])].map((w) => `${lang} ${path} at ${width} px: ${w}`));
      }
    }
  }
  expect(found).toEqual([]);
});
