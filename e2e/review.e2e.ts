import { expect, test } from "@playwright/test";
import { aiSuggested, d1, syncedFiled } from "./d1";

test("a 待確認 card whose AI suggestion is below the 信心度門檻 is marked 「AI 沒把握」 and listed first", async ({ page }) => {
  // Two AI suggestions waiting for the owner: the newer one sure, the older one below the default 門檻 (0.85). Newest
  // first would put the sure one ahead; the unsure one comes first instead.
  aiSuggested("e2e-unsure", "2025-11-03", "Example Unsure Vendor", -700, "6060", 0.4);
  aiSuggested("e2e-sure", "2025-11-20", "Example Sure Vendor", -900, "6060", 0.97);

  await page.goto("/review");
  await expect(page.locator("div.card[id^='r-']").first()).toHaveAttribute("id", "r-e2e-unsure");
  await expect(page.locator("#r-e2e-unsure").getByText("AI 沒把握", { exact: true })).toBeVisible();
  await expect(page.locator("#r-e2e-sure").getByText("AI 沒把握", { exact: true })).toHaveCount(0);
  await expect(page.locator("#r-e2e-sure")).toContainText("Example Sure Vendor");
});

test("「這個對象以後都這樣分」 starts checked for a payee the owner keeps confirming the same way, but never on a Treasury card", async ({ page }) => {
  // The owner confirmed the same 分類 three times for a vendor and for a Treasury type; the AI suggests it again for both
  for (const n of [1, 2, 3]) {
    syncedFiled(`e2e-vendor-${n}`, `2025-11-0${n}`, -300, "6990", null, { payee: "Example Repeat Vendor" });
    syncedFiled(`e2e-fund-${n}`, `2025-11-0${n}`, 500, "4950", null, { treasury: "maturityPosted" });
  }
  syncedFiled("e2e-vendor-new", "2025-11-21", -300, "6990", 0.95, { payee: "Example Repeat Vendor" });
  syncedFiled("e2e-fund-new", "2025-11-22", 500, "4950", 0.95, { treasury: "maturityPosted" });

  await page.goto("/review");
  const box = (id: string) => page.locator(`#r-${id}`).getByRole("checkbox", { name: "這個對象以後都這樣分", exact: true });
  await expect(box("e2e-vendor-new")).toBeChecked();
  // Every Treasury 交易's payee is the account: a 規則 from it would file every Treasury type with no 固定對應 alike
  await expect(box("e2e-fund-new")).not.toBeChecked();
});

test("a pre-checked 「這個對象以後都這樣分」 is unchecked when the owner picks another 分類 on the card", async ({ page }) => {
  // The owner confirmed 6060 twice for this payee (確認筆數 is 2 by default), and the AI suggests 6060 again. Picking
  // another 分類 means the suggestion was wrong: the 規則 the history backs is not the one the card would now make.
  for (const n of [1, 2, 3]) aiSuggested(`e2e-repeat-${n}`, `2025-10-0${n}`, "Example Repeat Payee", -400, "6060", 0.95);
  d1(
    "UPDATE transactions SET payee_norm = 'EXAMPLE REPEAT PAYEE' WHERE id IN ('e2e-repeat-1', 'e2e-repeat-2', 'e2e-repeat-3');" +
      "UPDATE transactions SET review_status = 'confirmed', classified_by = 'user' WHERE id IN ('e2e-repeat-1', 'e2e-repeat-2')",
  );

  await page.goto("/review");
  const card = page.locator("#r-e2e-repeat-3");
  const box = card.getByRole("checkbox", { name: "這個對象以後都這樣分", exact: true });
  await expect(box).toBeChecked();
  await card.getByRole("combobox", { name: "分類", exact: true }).selectOption("6990");
  await expect(box).not.toBeChecked();
});

test("確認全部有把握的 confirms the cards marked 有把握 at once, on their shown 分類, and leaves the others", async ({ page }) => {
  // The owner confirmed 6990 twice for this payee; the AI suggests it again, sure of it. Another card is not sure.
  for (const n of [1, 2]) syncedFiled(`e2e-bulk-${n}`, `2025-09-0${n}`, -250, "6990", null, { payee: "Example Bulk Vendor" });
  syncedFiled("e2e-bulk-new", "2025-09-20", -250, "6990", 0.96, { payee: "Example Bulk Vendor" });
  aiSuggested("e2e-bulk-unsure", "2025-09-21", "Example Bulk Unsure", -250, "6060", 0.3);

  await page.goto("/review");
  await expect(page.locator("#r-e2e-bulk-new").getByText("有把握", { exact: true })).toBeVisible();
  await expect(page.locator("#r-e2e-bulk-unsure").getByText("有把握", { exact: true })).toHaveCount(0);
  page.once("dialog", (d) => void d.accept());
  await page.getByRole("button", { name: /^確認全部有把握的（\d+ 筆）$/ }).click();
  await expect(page.getByRole("status")).toContainText(/已確認 \d+ 筆。/);
  await expect(page.locator("#r-e2e-bulk-new")).toHaveCount(0);
  await expect(page.locator("#r-e2e-bulk-unsure")).toBeVisible();
  await expect(page.getByRole("button", { name: /^確認全部有把握的/ })).toHaveCount(0);
});

test("a card left open says what changed since, and confirms nothing until the page shows it", async ({ page }) => {
  aiSuggested("e2e-moved", "2025-07-10", "Example Moved Vendor", -700, "6060", 0.4);
  await page.goto("/review?txn=e2e-moved");
  const card = page.locator("#r-e2e-moved");
  const confirm = card.getByRole("button", { name: "確認", exact: true });
  // The bank changes the amount while the page is open
  d1(
    "UPDATE transactions SET amount_cents = -7000 WHERE id = 'e2e-moved';" +
      "UPDATE money_accounts SET source_balance_cents = source_balance_cents - 6300 WHERE id = 'e2e-checking'",
  );
  await confirm.click();
  await expect(card.getByRole("alert")).toHaveText("這筆交易剛剛有變動（金額：-$7.00 → -$70.00），沒有寫入，請重新整理再看一次");

  await page.reload();
  await expect(card).toContainText("$70.00");
  await confirm.click();
  await expect(card).toHaveCount(0);
});

test("a 規則 made on a card takes the payee's other cards along: those it confirms go too, a 大額 one stays with its new 分類", async ({ page }) => {
  syncedFiled("e2e-along-1", "2025-06-01", -300, "6060", 0.5, { payee: "Example Along Vendor" });
  syncedFiled("e2e-along-2", "2025-06-02", -300, "6060", 0.5, { payee: "Example Along Vendor" });
  syncedFiled("e2e-along-large", "2025-06-03", -900000, "6060", 0.5, { payee: "Example Along Vendor" });
  await page.goto("/review?txn=e2e-along-1");
  const card = page.locator("#r-e2e-along-1");
  await card.getByRole("combobox", { name: "分類", exact: true }).selectOption("6200");
  await card.getByRole("checkbox", { name: "這個對象以後都這樣分", exact: true }).check();
  await card.getByRole("button", { name: "確認", exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(page.locator("#r-e2e-along-2")).toHaveCount(0);
  const large = page.locator("#r-e2e-along-large");
  await expect(large.getByRole("combobox", { name: "分類", exact: true })).toHaveValue("6200");
  // Without loading the page again
  await large.getByRole("button", { name: "確認", exact: true }).click();
  await expect(large).toHaveCount(0);
});

test("the 待確認 chip in the 交易 list leads to that 交易's card, the first on the page", async ({ page }) => {
  aiSuggested("e2e-chip-old", "2025-08-01", "Example Chip Vendor", -350, "6060", 0.95);
  aiSuggested("e2e-chip-new", "2025-08-30", "Example Chip Other", -350, "6060", 0.2);
  await page.goto("/transactions?q=Example+Chip+Vendor");
  await page.locator("#t-e2e-chip-old").getByRole("link", { name: "待確認" }).click();
  await expect(page.locator("div.card[id^='r-']").first()).toHaveAttribute("id", "r-e2e-chip-old");
});

test("a 交易's page names who filed its 分類 in words, not as the stored code", async ({ page }) => {
  aiSuggested("e2e-provenance", "2026-03-21", "Example Provenance Vendor", -1500, "6060", 0.9);
  await page.goto("/transactions/e2e-provenance");
  await expect(page.locator("dl.kv").getByText("AI（e2e）（信心度 0.90）")).toBeVisible();
  await expect(page.locator("dl.kv").getByText("ai:e2e")).toHaveCount(0);
});
