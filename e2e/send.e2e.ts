import { expect, test, type Page } from "@playwright/test";
import { aiAnswer, aiSuggested, d1, syncedFiled } from "./d1";

// What becomes of a form after it is sent (src/views/send.tsx, public/app.js): done, refused, or no answer.

const NO_ANSWER = /^沒有收到回應/;

/** Every request to `path` gets no answer, until the function it returns is called. */
async function offline(page: Page, path: string) {
  await page.route(path, (r) => r.abort());
  return () => page.unroute(path);
}

test("a form that is refused says why, keeps what was filled in, and is taken once corrected", async ({ page }) => {
  await page.goto("/settings");
  const form = page.locator('form[action="/settings"]');
  const threshold = form.getByLabel("AI 信心度門檻（0 到 1）");
  const save = form.getByRole("button", { name: "儲存", exact: true });
  await form.getByLabel("公司名稱").fill("Example Refused LLC");
  await threshold.fill("85");
  await save.click();
  await expect(form.getByRole("alert")).toHaveText("AI 信心度門檻要是 0 到 1 的數字");
  await expect(form.getByRole("alert")).toBeInViewport();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(form.getByLabel("公司名稱")).toHaveValue("Example Refused LLC");
  await expect(threshold).toHaveValue("85");

  await threshold.fill("0.8");
  await save.click();
  await expect(page.locator(".org-name")).toHaveText("Example Refused LLC");
  await expect(form.getByRole("alert")).toHaveCount(0);
  await expect(threshold).toHaveValue("0.8");

  // Back to the defaults, so the other tests see the ledger as it starts
  await form.getByLabel("公司名稱").fill("");
  await threshold.fill("0.85");
  await save.click();
  await expect(page.locator(".org-name")).toHaveText("Ledger Book");
});

test("a form that gets no answer says so, and can be sent again", async ({ page }) => {
  aiSuggested("e2e-send-card", "2024-01-05", "Example Send Card", -700, "6060", 0.9);
  await page.goto("/review");
  const card = page.locator("#r-e2e-send-card");
  const confirm = card.getByRole("button", { name: "確認", exact: true });
  const online = await offline(page, "**/transactions/e2e-send-card/confirm");
  await confirm.click();
  await expect(card.getByRole("alert")).toHaveText(NO_ANSWER);
  await expect(confirm).toBeEnabled();

  await online();
  await confirm.click();
  await expect(card).toHaveCount(0);
});

test("a 分類 picked in the 交易 list goes back to the saved one when it is refused or gets no answer, saying why", async ({ page }) => {
  syncedFiled("e2e-send-row", "2024-02-05", -4900, "6200", null, { payee: "Example Send Row" });
  await page.goto("/transactions?q=Example+Send+Row");
  const row = page.locator("#t-e2e-send-row");
  const pick = row.getByRole("combobox", { name: "分類" });
  const online = await offline(page, "**/transactions/e2e-send-row/category");
  await pick.selectOption("6210");
  await expect(row.getByRole("alert")).toHaveText(NO_ANSWER);
  await expect(pick).toHaveValue("6200");
  await online();

  // Its month is closed after the page was opened
  d1("INSERT INTO period_locks (period, locked_at) VALUES ('2024-02', '2024-03-05T12:00:00Z')");
  await pick.selectOption("6210");
  await expect(row.getByRole("alert")).toContainText("2024-02 已關帳");
  await expect(pick).toHaveValue("6200");

  d1("DELETE FROM period_locks WHERE period = '2024-02'");
  const saved = page.waitForResponse("**/transactions/e2e-send-row/category");
  await pick.selectOption("6210");
  await saved;
  await expect(row.getByRole("alert")).toHaveCount(0);
  await page.reload();
  await expect(pick).toHaveValue("6210");
});

test("新增科目 on the 會計科目 page itself: the dialog closes and the new 會計科目 is in view", async ({ page }) => {
  await page.goto("/categories");
  await page.getByRole("button", { name: "＋ 新增科目" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("類型").selectOption("expense");
  await dialog.getByLabel("代碼（4 位數）").fill("7990");
  await dialog.getByLabel("名稱").fill("Example Send Category");
  await dialog.getByLabel("說明（AI 會照這個分類）").fill("Example description");
  await dialog.getByRole("button", { name: "新增", exact: true }).click();
  await expect(page.locator("#cat-7990")).toContainText("Example Send Category");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("#cat-7990")).toBeInViewport();

  // Edited in place, on the page whose address already ends in its #: the change shows
  const cat = page.locator("#cat-7990");
  await cat.getByText("編輯").click();
  await cat.getByLabel("名稱").fill("Example Send Category Renamed");
  await cat.getByRole("button", { name: "儲存" }).click();
  await expect(cat.locator("strong")).toHaveText("7990 Example Send Category Renamed");
});

test("an AI 指令 message that is refused keeps its text and its file", async ({ page }) => {
  aiAnswer("e2e-send-refused", "Example answer");
  await page.goto("/command/e2e-send-refused");
  const form = page.locator("form.composer");
  const box = form.getByRole("textbox", { name: "訊息" });
  await box.fill("Example message with a file");
  await form.locator('input[type="file"]').setInputFiles([{ name: "notes.html", mimeType: "text/html", buffer: Buffer.from("<html></html>") }]);
  await form.getByRole("button", { name: "送出" }).click();
  await expect(form.getByRole("alert")).toHaveText("notes.html：只能上傳 JPEG、PNG、WebP、HEIC 或 PDF");
  await expect(box).toHaveValue("Example message with a file");
  await expect(form.locator(".composer-files")).toHaveText("notes.html");
  expect(await form.locator('input[type="file"]').evaluate((i) => (i as HTMLInputElement).files!.length)).toBe(1);
  // Only the conversation as it was: no copy of the message that was not sent
  await expect(page.locator("#chat .msg-user")).toHaveCount(1);
});

test("a button pressed twice sends once", async ({ page }) => {
  syncedFiled("e2e-send-twice", "2024-04-05", -4900, "6200", null, { payee: "Example Send Twice" });
  d1("INSERT INTO period_locks (period, locked_at) VALUES ('2024-04', '2024-05-05T12:00:00Z')");
  await page.goto("/transactions/e2e-send-twice");
  const sent: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET") sent.push(new URL(r.url()).pathname);
  });
  const adjust = page.locator('form[action$="/adjust"]');
  await adjust.locator('select[name="category_code"]').selectOption("6210");
  await adjust.locator('input[name="reason"]').fill("Example reason");
  await adjust.getByRole("button", { name: "新增調整" }).dblclick();
  await expect(page.locator("dl.kv").getByText("（已調整為 6210 AI 服務）")).toBeVisible();
  expect(sent).toEqual(["/transactions/e2e-send-twice/adjust"]);
});

test("a sync's progress goes on after a read of it got no answer", async ({ page }) => {
  const now = "strftime('%Y-%m-%dT%H:%M:%SZ', 'now')";
  d1(`INSERT INTO sync_requests (id, started_at, status, attempt, alive_at) VALUES ('e2e-send-sync', ${now}, 'running', 'e2e-send-sync', ${now})`);
  let reads = 0;
  await page.route("**/sync/e2e-send-sync", (r) => (++reads === 1 ? r.abort() : r.continue()));
  await page.goto("/");
  const status = page.locator("#sync-status");
  await expect(status).toContainText("背景同步中");
  await expect.poll(() => reads).toBe(1);
  d1(`UPDATE sync_requests SET status = 'done', round = 1, finished_at = ${now} WHERE id = 'e2e-send-sync'`);
  await expect(status).toContainText("全部完成（1 輪）。", { timeout: 15_000 });
  await expect(status.getByRole("link", { name: "重新整理" })).toHaveAttribute("href", "");
});
