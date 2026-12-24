import { expect, test } from "@playwright/test";

test("a 交易 in a closed month offers 調整 instead of an edit; each 調整 records a reversing pair, the second from where the first left it", async ({ page }) => {
  // A 股東代墊 in a month that has ended
  await page.goto("/transactions?new=1");
  const dialog = page.getByRole("dialog");
  await dialog.locator('input[name="txn_date"]').fill("2025-01-15");
  await dialog.locator('input[name="amount"]').fill("12.00");
  await dialog.locator('input[name="payee"]').fill("Example Hardware Store");
  await dialog.getByRole("button", { name: "新增", exact: true }).click();
  await expect(page).toHaveURL(/\/transactions\/[0-9A-Z]{26}$/);
  const txnUrl = page.url();

  await page.goto("/periods");
  await page.locator('form[action="/periods/2025-01/lock"]').getByRole("button", { name: "關帳" }).click();
  await expect(page.locator('form[action="/periods/2025-01/unlock"]')).toBeVisible();

  await page.goto(txnUrl);
  await expect(page.locator('form[action$="/edit"]')).toHaveCount(0);
  const adjust = page.locator('form[action$="/adjust"]');
  await adjust.locator('select[name="category_code"]').selectOption("6210");
  await adjust.locator('input[name="reason"]').fill("Filed under the wrong 會計科目");
  await adjust.getByRole("button", { name: "新增調整" }).click();

  await expect(page).toHaveURL(txnUrl);
  await expect(page.getByText("調整 2025-01-15 的交易：沖回 6200")).toBeVisible();
  await expect(page.getByText("調整 2025-01-15 的交易：改記 6210")).toBeVisible();
  // The closed month's 交易 itself is unchanged, labelled with where its 調整 moved it
  await expect(page.locator("dl.kv").getByText(/^6200 /)).toBeVisible();
  await expect(page.locator("dl.kv").getByText("（已調整為 6210 AI 服務）")).toBeVisible();

  // A second 調整 starts from 6210: it reverses 6210, not the 交易's own 6200 again
  await expect(adjust.locator('select[name="category_code"]')).toHaveValue("6210");
  await adjust.locator('select[name="category_code"]').selectOption("6990");
  await adjust.locator('input[name="reason"]').fill("Not a software expense");
  await adjust.getByRole("button", { name: "新增調整" }).click();

  await expect(page).toHaveURL(txnUrl);
  await expect(page.getByText("調整 2025-01-15 的交易：沖回 6210")).toBeVisible();
  await expect(page.getByText("調整 2025-01-15 的交易：改記 6990")).toBeVisible();
  await expect(page.getByText("調整 2025-01-15 的交易：沖回 6200")).toHaveCount(1);
  await expect(page.locator("dl.kv").getByText("（已調整為 6990 其他費用）")).toBeVisible();

  // Money moved once: the two 調整 (four rows, which add up to nothing) are neither money in nor money out
  await page.goto("/transactions?q=Example+Hardware+Store");
  await expect(page.locator(".ph-sub")).toHaveText("共 5 筆・已入帳流入 $0.00、流出 -$12.00、淨額 -$12.00");
});

test("a 交易 in a closed month takes a 備註 alone, and it is still there after a reload", async ({ page }) => {
  // A 股東代墊 in a month that has ended
  await page.goto("/transactions?new=1");
  const dialog = page.getByRole("dialog");
  await dialog.locator('input[name="txn_date"]').fill("2025-04-15");
  await dialog.locator('input[name="amount"]').fill("18.00");
  await dialog.locator('input[name="payee"]').fill("Example Domain Registrar");
  await dialog.getByRole("button", { name: "新增", exact: true }).click();
  await expect(page).toHaveURL(/\/transactions\/[0-9A-Z]{26}$/);
  const txnUrl = page.url();

  await page.goto("/periods");
  await page.locator('form[action="/periods/2025-04/lock"]').getByRole("button", { name: "關帳" }).click();
  await expect(page.locator('form[action="/periods/2025-04/unlock"]')).toBeVisible();

  // No edit of the 分類, a 調整 for that, and a form for the 備註 alone
  await page.goto(txnUrl);
  await expect(page.locator('form[action$="/edit"]')).toHaveCount(0);
  await expect(page.locator('form[action$="/adjust"]')).toBeVisible();
  const note = page.locator('form[action$="/note"]');
  await expect(note.getByText("這個月已關帳，這裡只改備註：分類和確認狀態都不會變。", { exact: true })).toBeVisible();
  await note.getByLabel("備註").fill("Renewal of example.com");
  await note.getByRole("button", { name: "儲存備註" }).click();
  await expect(page.locator("dl.kv").getByText("Renewal of example.com", { exact: true })).toBeVisible();

  await page.reload();
  await expect(page.locator("dl.kv").getByText("Renewal of example.com", { exact: true })).toBeVisible();
  await expect(note.getByLabel("備註")).toHaveValue("Renewal of example.com");
  // The closed month's 交易 is otherwise as it was
  await expect(page.locator("dl.kv").getByText("已關帳", { exact: true })).toBeVisible();
  await expect(page.locator("dl.kv").getByText("已確認", { exact: true })).toBeVisible();
  await expect(page.locator("dl.kv").getByText(/^6200 /)).toBeVisible();
});

test("新增交易 refuses an amount over the largest one, in the dialog, and records it once corrected", async ({ page }) => {
  await page.goto("/transactions?new=1");
  const dialog = page.getByRole("dialog");
  await dialog.locator('input[name="txn_date"]').fill("2025-05-15");
  await dialog.locator('input[name="amount"]').fill("1,000,000,000.01");
  await dialog.locator('input[name="payee"]').fill("Example Typing Slip");
  await dialog.getByRole("button", { name: "新增", exact: true }).click();
  await expect(dialog.getByText("金額太大，一筆最多 $1,000,000,000.00")).toBeVisible();
  await dialog.locator('input[name="amount"]').fill("10.01");
  await dialog.getByRole("button", { name: "新增", exact: true }).click();
  await expect(page).toHaveURL(/\/transactions\/[0-9A-Z]{26}$/);
  await expect(page.getByText("$10.01").first()).toBeVisible();
});

test("a 收據 upload is all or nothing: when the second of two files is refused, neither is stored", async ({ page }) => {
  await page.goto("/transactions?new=1");
  const dialog = page.getByRole("dialog");
  await dialog.locator('input[name="txn_date"]').fill("2025-03-10");
  await dialog.locator('input[name="amount"]').fill("30.00");
  await dialog.locator('input[name="payee"]').fill("Example Office Supply");
  await dialog.getByRole("button", { name: "新增", exact: true }).click();
  await expect(page).toHaveURL(/\/transactions\/[0-9A-Z]{26}$/);
  const txnUrl = page.url();

  const receipts = page.locator("#receipts");
  const pdf = { name: "invoice.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7\n1 0 obj\n") };
  const html = { name: "notes.html", mimeType: "text/html", buffer: Buffer.from("<html></html>") };
  await receipts.locator('input[name="file"]').setInputFiles([pdf, html]);
  await receipts.getByRole("button", { name: "上傳" }).click();
  await expect(page.getByText("notes.html：只能上傳 JPEG、PNG、WebP、HEIC 或 PDF")).toBeVisible();

  await page.goto(txnUrl);
  await expect(receipts.getByText("還沒有收據。")).toBeVisible();

  // The accepted file alone is stored
  await receipts.locator('input[name="file"]').setInputFiles([pdf]);
  await receipts.getByRole("button", { name: "上傳" }).click();
  await expect(page).toHaveURL(/\?#receipts$/);
  await expect(receipts.getByRole("link", { name: "invoice.pdf" })).toBeVisible();
  await expect(receipts.getByText("還沒有收據。")).toHaveCount(0);
});
