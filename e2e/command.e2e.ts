import { expect, test, type Page } from "@playwright/test";
import { PRESETS } from "../src/command/presets";
import { aiAnswer, aiProposals, d1, syncedUncategorized } from "./d1";

/** Records a 股東代墊 through the 新增交易 form and returns its id. */
async function ownerPaid(page: Page, origin: string, txn_date: string, payee: string) {
  const res = await page.request.post("/transactions", {
    headers: { Origin: origin },
    form: { account_id: "owner_paid", txn_date, amount: "15.00", direction: "out", payee, category_code: "6200" },
    maxRedirects: 0,
  });
  expect(res.status()).toBe(303);
  return res.headers()["location"].split("/").pop()!;
}

/** Closes the month on the 關帳 page, or reopens it with a reason. */
async function closeMonth(page: Page, period: string, close: boolean) {
  await page.goto("/periods");
  const row = page.locator(`#p-${period}`);
  if (close) {
    await row.getByRole("button", { name: "關帳" }).click();
    await expect(row.getByText("已關帳")).toBeVisible();
  } else {
    await row.locator('input[name="reason"]').fill("Example correction");
    await row.getByRole("button", { name: "解除" }).click();
    await expect(row.getByText("可以關帳")).toBeVisible();
  }
}

test("a 股東代墊 提案 card warns once its month closes, and stops once the month is reopened", async ({ page, baseURL }) => {
  // A month with a 股東代墊 in it, so it can be closed, and a 提案 of another one in the same month
  await ownerPaid(page, new URL(baseURL!).origin, "2025-09-03", "Example Courier");
  aiProposals("e2e-month", [{ kind: "owner_paid", account_id: "owner_paid", txn_date: "2025-09-10", amount_cents: 2500, payee: "Example Bookshop", category_code: "6060", description: null, file: null }]);
  const card = page.locator("#p-e2e-month-p1");
  const closed = "2025-09 已關帳，不能新增交易到這個月，確認時會失敗；要先解除關帳";

  await page.goto("/command/e2e-month");
  await expect(card.getByRole("button", { name: "確認記帳" })).toBeVisible();
  await expect(card.getByText(closed)).toHaveCount(0);

  await closeMonth(page, "2025-09", true);
  await page.goto("/command/e2e-month");
  await expect(card.getByText(closed)).toBeVisible();

  await closeMonth(page, "2025-09", false);
  await page.goto("/command/e2e-month");
  await expect(card.getByRole("button", { name: "確認記帳" })).toBeVisible();
  await expect(card.getByText(closed)).toHaveCount(0);
});

test("a 改分類 提案 card says why confirming it records a 調整: its month is closed, or a 調整 already moved the 交易", async ({ page, baseURL }) => {
  const txnId = await ownerPaid(page, new URL(baseURL!).origin, "2025-10-06", "Example Cloud Host");
  await closeMonth(page, "2025-10", true);
  aiProposals("e2e-why", [{ kind: "category", txn_id: txnId, from_code: "6200", category_code: "6210", reason: "AI, not hosting" }]);
  const card = page.locator("#p-e2e-why-p1");

  await page.goto("/command/e2e-why");
  await expect(card.getByLabel("調整原因（月份已關帳，會在今天記一對調整）", { exact: true })).toHaveAttribute("name", "reason");

  // A 調整 on the 交易's own page, then the month is reopened: a correction is still a 調整, but not because of the month
  await page.goto(`/transactions/${txnId}`);
  const adjust = page.locator('form[action$="/adjust"]');
  await adjust.locator('select[name="category_code"]').selectOption("6990");
  await adjust.locator('input[name="reason"]').fill("Not a software expense");
  await adjust.getByRole("button", { name: "新增調整" }).click();
  await expect(page.getByText("調整 2025-10-06 的交易：改記 6990")).toBeVisible();
  await closeMonth(page, "2025-10", false);

  await page.goto("/command/e2e-why");
  await expect(card.getByText("目前：6990 其他費用")).toBeVisible();
  await expect(card.getByLabel("調整原因（這筆交易已經用調整改過分類，會在今天再記一對調整）", { exact: true })).toHaveAttribute("name", "reason");
  await expect(card).not.toContainText("月份已關帳");
});

test("a conversation whose answer nests a quote thousands deep still opens, drawn 8 deep", async ({ page }) => {
  aiAnswer("e2e-quotes", `Before the quote\n\n${">".repeat(20000)} Example quote`);
  await page.goto("/command/e2e-quotes");
  await expect(page.getByText("Before the quote")).toBeVisible();
  await expect(page.locator("blockquote")).toHaveCount(8);
  // It can still be asked on
  await expect(page.locator('textarea[name="text"]')).toBeVisible();
});

test("a 常用指令 puts its prompt in the message box without sending it; /command?preset=<id> opens with it, an unknown id empty", async ({ page }) => {
  const [first, second] = PRESETS;
  const box = page.getByRole("textbox", { name: "訊息" });
  const sent: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET") sent.push(`${r.method()} ${r.url()}`);
  });

  await page.goto("/command");
  await expect(box).toHaveValue("");
  // As a chat's start page: the greeting, the message box under it, the 常用指令 under the box
  const greeting = (await page.getByRole("heading", { name: "今天要處理哪一筆帳？" }).boundingBox())!;
  const boxAt = (await box.boundingBox())!;
  const presetAt = (await page.getByRole("button", { name: second.name, exact: true }).boundingBox())!;
  expect(greeting.y).toBeLessThan(boxAt.y);
  expect(presetAt.y).toBeGreaterThan(boxAt.y + boxAt.height);
  await page.getByRole("button", { name: second.name, exact: true }).click();
  await expect(box).toHaveValue(second.prompt);
  await expect(box).toBeFocused();
  // Nothing was sent: the owner can still attach an invoice or add details
  await expect(page).toHaveURL(/\/command$/);
  expect(sent).toEqual([]);

  await page.goto(`/command?preset=${first.id}`);
  await expect(box).toHaveValue(first.prompt);
  await page.goto("/command?preset=no-such-preset");
  await expect(box).toHaveValue("");
  expect(sent).toEqual([]);
});

test("confirming a 新增提醒事項 card, as the owner edited it, lists the new 提醒事項 on the 提醒事項 page", async ({ page }) => {
  aiProposals("e2e-reminder", [{ kind: "reminder_add", title: "Example registered agent renewal", due_date: "2027-02-01", repeat_months: 12, category: "renewal", note: null }]);
  const card = page.locator("#p-e2e-reminder-p1");

  await page.goto("/command/e2e-reminder");
  await expect(card.getByLabel("項目", { exact: true })).toHaveValue("Example registered agent renewal");
  await expect(card.getByLabel("重複方式", { exact: true })).toHaveValue("12");
  await card.getByLabel("說明", { exact: true }).fill("Example Agent Co, $125 a year");
  await card.getByRole("button", { name: "確認新增" }).click();
  await expect(card.getByText("已新增")).toBeVisible();

  await card.getByRole("link", { name: "看提醒事項" }).click();
  const row = page.getByRole("row").filter({ hasText: "Example registered agent renewal" });
  await expect(row).toContainText("2027-02-01");
  await expect(row).toContainText("Example Agent Co, $125 a year");
  await expect(row).toContainText("每年");
});

test("a 偵測續約 card says where its 提醒事項 came from, and 不要 says that payee is not proposed again", async ({ page }) => {
  aiProposals("e2e-renewal", [{
    kind: "reminder_add", title: "Example registrar renewal", due_date: "2027-03-01", repeat_months: 12, category: "renewal",
    note: "上次 2026-03-01 扣 $20.00；近 13 個月 1 筆，$20.00", payee_norm: "EXAMPLE REGISTRAR", reason: "Domain renewal, once a year",
  }]);
  const card = page.locator("#p-e2e-renewal-p1");

  await page.goto("/command/e2e-renewal");
  await expect(card).toContainText("偵測續約：EXAMPLE REGISTRAR");
  await expect(card).toContainText("Domain renewal, once a year");
  await expect(card.getByLabel("到期日（重複的話填第一期）", { exact: true })).toHaveValue("2027-03-01");
  await card.getByRole("button", { name: "不要" }).click();
  await expect(card).toContainText("偵測續約不會再提這個對象");
  await page.reload();
  await expect(card).toContainText("偵測續約不會再提這個對象");
});

test("confirming a 新增會計科目 card, as the owner edited it, lists the new 會計科目 on the 會計科目 page", async ({ page }) => {
  aiProposals("e2e-coa", [{ kind: "coa_add", code: "6230", type: "expense", name: "Example courses", description: "Example online courses for the business.", irs_ref: null, always_review: false }]);
  const card = page.locator("#p-e2e-coa-p1");

  await page.goto("/command/e2e-coa");
  await expect(card.getByLabel("代碼（4 位數）", { exact: true })).toHaveValue("6230");
  await expect(card.getByLabel("類型", { exact: true })).toHaveValue("expense");
  await card.getByLabel("名稱", { exact: true }).fill("Example courses and books");
  await card.getByRole("button", { name: "確認新增" }).click();
  await expect(card.getByText("已新增")).toBeVisible();

  await card.getByRole("link", { name: "看會計科目" }).click();
  const row = page.locator("#cat-6230");
  await expect(row).toContainText("Example courses and books");
  await expect(row).toContainText("費用");
  await expect(row).toContainText("Example online courses for the business.");
});

test("confirming a 新增規則 card, as the owner edited it, lists the new 規則 on the 規則 page", async ({ page }) => {
  aiProposals("e2e-rule", [{
    kind: "rule_add",
    rule: {
      payee_type: "equals", payee_value: "EXAMPLE RULE SAAS", desc_type: null, desc_value: null, gl_code: null, txn_kind: null, counterparty_id: null, card_id: null,
      stripe_product_id: null, direction: "out", amount_min_cents: null, amount_max_cents: null, priority: 100, category_code: "6060", auto_confirm: 1,
    },
  }]);
  const card = page.locator("#p-e2e-rule-p1");

  await page.goto("/command/e2e-rule");
  await expect(card.getByText("提案：對象等於「EXAMPLE RULE SAAS」，且 方向是流出 → 6060 辦公費用")).toBeVisible();
  await expect(card.getByText("確認後會重新套用到還沒確認的交易；已經確認的交易不會變。")).toBeVisible();
  await expect(card.getByLabel("對象", { exact: true })).toHaveValue("EXAMPLE RULE SAAS");
  await card.getByLabel("優先順序（小的先）", { exact: true }).fill("40");
  await card.getByRole("button", { name: "確認新增" }).click();
  await expect(card.getByText("已新增")).toBeVisible();

  await card.getByRole("link", { name: "看規則" }).click();
  const row = page.locator("tr", { hasText: "EXAMPLE RULE SAAS" });
  await expect(row).toContainText("對象等於「EXAMPLE RULE SAAS」，且 方向是流出");
  await expect(row).toContainText("6060 辦公費用");
  await expect(row.locator("td").first()).toHaveText("40");
});

test("confirming a 確認交易 card moves the 交易 out of 待確認", async ({ page }) => {
  // A synced 交易 the AI filed under 6060 but left for the owner to confirm
  syncedUncategorized("e2e-paper", "2025-11-14", "Example Paper Co", -1200);
  d1("UPDATE transactions SET category_code = '6060', classified_by = 'ai:e2e', ai_reason = 'Office paper' WHERE id = 'e2e-paper'");
  aiProposals("e2e-txn", [{ kind: "txn_confirm", txn_id: "e2e-paper", was: "2025-11-14 Example Paper Co -$12.00" }]);
  const card = page.locator("#p-e2e-txn-p1");

  await page.goto("/review");
  await expect(page.locator("#r-e2e-paper")).toBeVisible();

  await page.goto("/command/e2e-txn");
  await expect(card.getByText("目前：6060 辦公費用 · 待確認")).toBeVisible();
  await expect(card.getByText("確認後：確認分類 6060 辦公費用，從待確認移走")).toBeVisible();
  await card.getByRole("button", { name: "確認", exact: true }).click();
  await expect(card.getByText("已確認")).toBeVisible();

  await page.goto("/review");
  await expect(page.locator("#r-e2e-paper")).toHaveCount(0);
  await page.goto("/transactions/e2e-paper");
  await expect(page.locator(".chip", { hasText: "已確認" })).toBeVisible();
});

test("a 提案 card left open says what changed since, and can be confirmed once the page shows it", async ({ page }) => {
  syncedUncategorized("e2e-stale", "2025-11-16", "Example Stale Co", -1600);
  d1("UPDATE transactions SET category_code = '6060', classified_by = 'ai:e2e', ai_reason = 'Office paper' WHERE id = 'e2e-stale'");
  aiProposals("e2e-stale-card", [{ kind: "txn_confirm", txn_id: "e2e-stale", was: "2025-11-16 Example Stale Co -$16.00" }]);
  const card = page.locator("#p-e2e-stale-card-p1");
  const confirm = card.getByRole("button", { name: "確認", exact: true });

  await page.goto("/command/e2e-stale-card");
  d1("UPDATE transactions SET category_code = '6990' WHERE id = 'e2e-stale'");
  await confirm.click();
  await expect(card.getByRole("alert")).toHaveText("這筆交易剛剛有變動（分類：6060 → 6990），沒有寫入，請重新整理再看一次");

  await page.reload();
  await expect(card.getByText("目前：6990 其他費用 · 待確認")).toBeVisible();
  await confirm.click();
  await expect(card.getByText("已確認")).toBeVisible();
});

test("two 提案 on one 交易 are confirmed one after the other, without loading the page again", async ({ page }) => {
  syncedUncategorized("e2e-both", "2025-11-18", "Example Both Co", -1800);
  syncedUncategorized("e2e-both-other", "2025-11-18", "Example Other Co", -1900);
  aiProposals("e2e-both-cards", [
    { kind: "category", txn_id: "e2e-both", from_code: "9999", category_code: "6060", reason: "Example" },
    { kind: "category", txn_id: "e2e-both", from_code: "9999", category_code: "6990", reason: "Example" },
    { kind: "category", txn_id: "e2e-both-other", from_code: "9999", category_code: "6060", reason: "Example" },
  ]);
  const card = (n: number) => page.locator(`#p-e2e-both-cards-p${n}`);
  const confirm = (n: number) => card(n).getByRole("button", { name: "確認修改" });
  await page.goto("/command/e2e-both-cards");
  // What is typed in a card about another 交易 stays as it is
  const other = card(3).getByRole("combobox").first();
  await other.selectOption("6990");
  await confirm(1).click();
  await expect(card(1).getByText("已修改")).toBeVisible();
  await expect(card(2)).toContainText("目前：6060 辦公費用");
  await expect(other).toHaveValue("6990");
  await confirm(2).click();
  await expect(card(2).getByText("已修改")).toBeVisible();
});

test("a reply still awaited when its conversation is deleted in another tab stops waiting and says so", async ({ page, baseURL }) => {
  aiAnswer("e2e-gone", "Example answer");
  d1("UPDATE command_turns SET status = 'running', answer = '' WHERE conversation_id = 'e2e-gone'");
  await page.goto("/command/e2e-gone");
  await expect(page.getByText("AI 正在思考…")).toBeVisible();
  const res = await page.request.post("/command/e2e-gone/delete", { headers: { Origin: new URL(baseURL!).origin }, maxRedirects: 0 });
  expect(res.status()).toBe(303);
  await expect(page.getByText("這個對話已經刪除或過期，不會再有回答。")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("AI 正在思考…")).toHaveCount(0);
});

test("confirming a 收據 card shows the 收據 on the 交易明細 page", async ({ page }) => {
  // A synced 交易 with no 收據, and the invoice for it attached in the conversation
  syncedUncategorized("e2e-hosting", "2025-12-05", "Example Hosting", -2400);
  aiProposals("e2e-invoice", [{ kind: "receipt", txn_id: "e2e-hosting", was: "2025-12-05 Example Hosting -$24.00", file: 1 }], [
    { name: "example-hosting-invoice.pdf", type: "application/pdf", data: new TextEncoder().encode("%PDF-1.7\n1 0 obj\n") },
  ]);
  const card = page.locator("#p-e2e-invoice-p1");

  await page.goto("/command/e2e-invoice");
  await expect(card.getByRole("link", { name: "2025-12-05 Example Hosting" })).toHaveAttribute("href", "/transactions/e2e-hosting");
  await expect(card.getByText("收據：還沒有")).toBeVisible();
  await expect(card.getByText("確認後：把檔案 1「example-hosting-invoice.pdf」存成這筆交易的收據")).toBeVisible();
  await card.getByRole("button", { name: "確認附上" }).click();
  await expect(card.getByText("已附上")).toBeVisible();

  await card.getByRole("link", { name: "看這筆交易" }).click();
  await expect(page.locator("#receipts").getByRole("link", { name: "example-hosting-invoice.pdf" })).toBeVisible();
});
