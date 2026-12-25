import { expect, test, type Locator, type Page } from "@playwright/test";
import { aiProposals, syncedUncategorized } from "./d1";

/** Collects what a healthy page never produces: script errors, failed requests, requests to another origin. */
function watch(page: Page, origin: string) {
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(`script error: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`console error: ${m.text()}`);
  });
  page.on("requestfailed", (r) => problems.push(`request failed: ${r.url()}`));
  page.on("request", (r) => {
    if (new URL(r.url()).origin !== origin) problems.push(`request to another origin: ${r.url()}`);
  });
  page.on("response", (r) => {
    if (r.status() >= 400) problems.push(`${r.status()}: ${r.url()}`);
  });
  return problems;
}

test("every page in the sidebar opens on an empty ledger without an error", async ({ page, baseURL }) => {
  const problems = watch(page, new URL(baseURL!).origin);
  await page.goto("/");
  const links = await page
    .getByRole("navigation", { name: "主選單" })
    .getByRole("link")
    .evaluateAll((as) => as.map((a) => ({ href: a.getAttribute("href")!, label: a.textContent!.trim() })));
  // A sidebar that lost its links would make the loop below pass without testing anything.
  expect(links.length).toBeGreaterThanOrEqual(13);

  for (const { href, label } of links) {
    await page.goto(href);
    await expect(page.getByRole("navigation", { name: "主選單" }).getByRole("link", { name: label, exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.locator("main, body").first()).not.toContainText("伺服器發生錯誤");
  }
  expect(problems).toEqual([]);
});

test("the sidebar has no general journal and no unfinished entries", async ({ page }) => {
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "主選單" });
  // The general journal is not part of the system: docs/adr/0007-no-general-journal.md.
  await expect(nav).not.toContainText("分錄");
  await expect(nav).not.toContainText("開發中");
});

test("the pages answer with the security headers", async ({ request }) => {
  const res = await request.get("/");
  expect(res.headers()["content-security-policy"]).toContain("default-src 'self'");
  expect(res.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(res.headers()["x-content-type-options"]).toBe("nosniff");
  expect(res.headers()["cache-control"]).toBe("no-store");
});

test("the pages name an icon that the site serves", async ({ page, request }) => {
  await page.goto("/");
  const icon = page.locator('head link[rel="icon"]');
  await expect(icon).toHaveCount(1);
  const res = await request.get((await icon.getAttribute("href"))!);
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toMatch(/^image\//);
});

test("the rule form's conditions name their text box and their match type", async ({ page }) => {
  await page.goto("/rules?new=1");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("對象", { exact: true })).toHaveAttribute("name", "payee_value");
  await expect(dialog.getByLabel("對象：包含或等於")).toHaveAttribute("name", "payee_type");
  await expect(dialog.getByLabel("描述", { exact: true })).toHaveAttribute("name", "desc_value");
  await expect(dialog.getByLabel("描述：包含或等於")).toHaveAttribute("name", "desc_type");
});

test("the 交易 篩選 form names each of its fields, and a click on a label focuses its field", async ({ page }) => {
  await page.goto("/transactions");
  await page.locator("summary", { hasText: "篩選" }).click();
  const form = page.locator("form.filters");
  const fields = [["從", "from"], ["到", "to"], ["分類", "category"], ["帳戶", "account"], ["方向", "direction"], ["確認狀態", "review"], ["交易狀態", "status"], ["收據", "receipt"], ["關鍵字", "q"]];
  for (const [label, name] of fields) await expect(form.getByLabel(label, { exact: true })).toHaveAttribute("name", name);
  await form.getByText("關鍵字", { exact: true }).click();
  await expect(form.getByLabel("關鍵字", { exact: true })).toBeFocused();
});

test("the 報表 period form names its fields, the custom dates included", async ({ page }) => {
  await page.goto("/reports");
  const form = page.locator("form.period-picker");
  await expect(form.getByLabel("年份", { exact: true })).toHaveAttribute("name", "year");
  await form.getByLabel("期間", { exact: true }).selectOption("custom");
  // Choosing 自訂日期… shows the two dates and moves to the first one instead of sending the form.
  await expect(form.getByLabel("從", { exact: true })).toBeFocused();
  await expect(form.getByLabel("從", { exact: true })).toHaveAttribute("name", "from");
  await expect(form.getByLabel("到", { exact: true })).toBeVisible();
  await expect(form.getByLabel("到", { exact: true })).toHaveAttribute("name", "to");
});

/** Expects each [label, name] field of the form to be found by its label's own text, exactly. */
async function expectNamed(form: Locator, fields: [string, string][]) {
  for (const [label, name] of fields) await expect(form.getByLabel(label, { exact: true }), label).toHaveAttribute("name", name);
}

test("the 新增交易 dialog names each of its fields by the label alone, the lists included", async ({ page }) => {
  await page.goto("/transactions?new=1");
  const dialog = page.getByRole("dialog");
  await expectNamed(dialog, [["帳戶", "account_id"], ["日期", "txn_date"], ["金額（美元）", "amount"], ["方向", "direction"], ["對象", "payee"], ["描述", "description"], ["分類", "category_code"], ["備註", "note"]]);
  await dialog.getByText("分類", { exact: true }).click();
  await expect(dialog.getByLabel("分類", { exact: true })).toBeFocused();
});

test("the rule form names each of its lists by the label alone", async ({ page }) => {
  await page.goto("/rules?new=1");
  await expectNamed(page.getByRole("dialog"), [
    ["GL code", "gl_code"], ["交易類型", "txn_kind"], ["Mercury 對象（對方改名也認得）", "counterparty_id"], ["卡片", "card_id"], ["Stripe 商品（商品改名也認得）", "stripe_product_id"], ["方向", "direction"],
    ["優先順序（小的先）", "priority"], ["金額下限（美元，選填）", "amount_min"], ["金額上限（美元，選填）", "amount_max"], ["分類", "category_code"],
  ]);
});

test("each AI 提案 card names its fields by the label alone, when the same card shows more than once", async ({ page, baseURL }) => {
  // A 股東代墊 for the 改分類 提案 to point at
  const res = await page.request.post("/transactions", {
    headers: { Origin: new URL(baseURL!).origin },
    form: { account_id: "owner_paid", txn_date: "2025-08-04", amount: "18.00", direction: "out", payee: "Example Print Shop", category_code: "6200" },
    maxRedirects: 0,
  });
  expect(res.status()).toBe(303);
  const txnId = res.headers()["location"].split("/").pop()!;

  // An answer with two 新增股東代墊 提案 and one 改分類 提案, as the AI leaves them
  const owner = (payee: string) => ({ kind: "owner_paid" as const, account_id: "owner_paid", txn_date: "2025-08-05", amount_cents: 4200, payee, category_code: "6200", description: null, file: null });
  aiProposals("e2e-labels", [
    owner("Example Paper Co"),
    owner("Example Ink Co"),
    { kind: "category", txn_id: txnId, from_code: "6200", category_code: "6210", reason: "Printing, not software" },
  ]);

  await page.goto("/command/e2e-labels");
  for (const p of ["p1", "p2"]) {
    await expectNamed(page.locator(`#p-e2e-labels-${p}`), [["日期", "txn_date"], ["金額（美元）", "amount"], ["對象", "payee"], ["分類", "category_code"], ["描述", "description"]]);
  }
  await expect(page.locator("#p-e2e-labels-p2").getByLabel("對象", { exact: true })).toHaveValue("Example Ink Co");
  await expectNamed(page.locator("#p-e2e-labels-p3"), [["改成", "category_code"], ["原因", "reason"]]);
});

test("a 待確認 card names its 分類 list, so a screen reader reads 分類 and not the chosen category", async ({ page }) => {
  // A 交易 left 待分類 (9999) waits on 待確認
  syncedUncategorized("e2e-stationery", "2025-07-08", "Example Stationery", -500);

  await page.goto("/review");
  const card = page.locator("form").filter({ hasText: "Example Stationery" });
  await expect(card.getByLabel("分類", { exact: true })).toHaveAttribute("name", "category_code");
});

test("the pages open with their figures: 總覽 has its four tiles, 設定 its four groups, and a setting's label focuses its field", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".tiles .tile .k")).toHaveText(["現金合計", "本月淨現金流", "本月費用", "本月收入"]);

  await page.goto("/settings");
  await expect(page.locator(".settings-group h2")).toHaveText(["公司", "AI", "待確認", "提醒與寄信"]);
  const threshold = page.getByLabel("大額門檻（美元）", { exact: true });
  await expect(threshold).toHaveAccessibleDescription("達到這個金額一律送待確認");
  await page.getByText("大額門檻（美元）", { exact: true }).click();
  await expect(threshold).toBeFocused();
  // Only one of its choices sends it every day, so its name does not say 每日
  await expect(page.getByLabel("狀態信", { exact: true })).toHaveAttribute("name", "email_mode");
});

test("會計科目: 利息費用 says its line on Schedule C from 2026 on, where 16b is a vehicle loan, and the one before", async ({ page }) => {
  await page.goto("/categories");
  await expect(page.locator("#cat-6045")).toContainText("Schedule C 第 16c 行（2025 年度及以前是第 16b 行）");
});

test("對帳 on a phone: each amount of an account has its name beside it, where the table has no head", async ({ page }) => {
  syncedUncategorized("e2e-phone-recon", "2025-02-08", "Example Phone Reconciliation", -700);
  await page.goto("/reconciliation");
  const account = page.getByRole("row", { name: /^Example Checking/ });
  const amount = (name: string) => account.getByRole("cell", { name: new RegExp(`^${name} -?\\$[\\d,]+\\.\\d\\d$`) });
  await expect(page.getByRole("columnheader", { name: "帳上餘額", exact: true })).toBeVisible();
  await expect(amount("帳上餘額")).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("main thead")).toBeHidden();
  for (const name of ["帳上餘額", "銀行餘額", "差額"]) await expect(amount(name)).toBeVisible();
  await expect(account.getByRole("cell", { name: /^銀行餘額日期 \d{4}-\d\d-\d\d$/ })).toBeVisible();
});

test("one typeface everywhere: headings and figures use the body's system font, Apple's first", async ({ page }) => {
  await page.goto("/");
  const family = (selector: string) => page.locator(selector).first().evaluate((el) => getComputedStyle(el).fontFamily);
  const body = await family("body");
  // Chromium on macOS reports BlinkMacSystemFont as "system-ui"
  expect(body).toMatch(/^-apple-system, (BlinkMacSystemFont|"system-ui"), "SF Pro Text"/);
  for (const selector of [".org", "h1", "h2", ".tile .v"]) expect(await family(selector), selector).toBe(body);
  // One character is drawn differently in each of these languages
  for (const [lang, font] of Object.entries({ "zh-Hant": "PingFang TC", "zh-Hans": "PingFang SC", ja: "Hiragino Sans", ko: "Apple SD Gothic Neo" })) {
    await page.evaluate((l) => { document.documentElement.lang = l; }, lang);
    expect(await family("body"), lang).toContain(`"${font}"`);
  }
});

test("交易's month picker waits for a whole year while a month is typed digit by digit", async ({ page }) => {
  await page.goto("/transactions");
  const month = page.getByLabel("月份");
  const loaded: string[] = [];
  page.on("framenavigated", (f) => { if (f === page.mainFrame()) loaded.push(f.url()); });
  // Typing 2025 into the year makes 0002, 0020, 0202 first; Chromium fires change on each. The headless browser
  // cannot type into the field's parts, so the partial values are set as typing would leave them.
  for (const partial of ["0002-02", "0020-02", "0202-02"]) await month.evaluate((el: HTMLInputElement, v) => { el.value = v; el.dispatchEvent(new Event("change", { bubbles: true })); }, partial);
  await page.waitForTimeout(300);
  expect(loaded).toEqual([]);
  await month.fill("2025-02");
  await expect(page).toHaveURL(/month=2025-02/);
});

test("the pages work as the design canvas draws them: a month on 交易, 關帳 cards, 設定's section links, 會計科目's 停用 list", async ({ page }) => {
  syncedUncategorized("e2e-canvas-feb", "2025-02-06", "Example Canvas February", -700);
  syncedUncategorized("e2e-canvas-jul", "2025-07-06", "Example Canvas July", -800);

  // 交易: each tab says how many it holds, and picking a month narrows the list at once
  await page.goto("/transactions");
  await expect(page.getByRole("navigation", { name: "交易的範圍" }).getByRole("link")).toHaveText([/^全部 \d+$/, /^待確認 \d+$/, /^沒有收據 \d+$/]);
  await page.getByLabel("月份").fill("2025-02");
  await expect(page).toHaveURL(/month=2025-02/);
  await expect(page.getByRole("link", { name: "Example Canvas February" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Example Canvas July" })).toHaveCount(0);
  await expect(page.getByLabel("月份")).toHaveValue("2025-02");

  // 關帳: a card for the month, saying what stands in the way, its 關帳 refused until then
  await page.goto("/periods");
  const feb = page.locator("#p-2025-02");
  await expect(feb.getByRole("link", { name: "2025-02" })).toBeVisible();
  await expect(feb).toContainText("待確認的交易");
  await expect(feb.getByRole("button", { name: "關帳" })).toBeDisabled();

  // 設定: the row of links jumps to a group
  await page.goto("/settings");
  await page.getByRole("navigation", { name: "設定的段落" }).getByRole("link", { name: "待確認" }).click();
  await expect(page).toHaveURL(/#settings-review$/);
  await expect(page.locator("#settings-review")).toBeInViewport();

  // 會計科目: the 停用 ones come back when asked for
  await page.goto("/categories");
  const rows = page.locator("tbody tr");
  const active = await rows.count();
  await page.getByLabel(/顯示停用的科目/).check();
  await expect(page).toHaveURL(/inactive=1/);
  await expect(rows).not.toHaveCount(active);
  await expect(page.locator("tr.off").first()).toContainText("停用");
});

test("報表 switches between its usual periods with one press, and 總覽 lists what waits", async ({ page }) => {
  await page.goto("/reports");
  const periods = page.getByRole("navigation", { name: "期間" });
  await expect(periods.getByRole("link", { name: "今年至今" })).toHaveAttribute("aria-current", "page");
  await periods.getByRole("link", { name: "上個月" }).click();
  await expect(page).toHaveURL(/preset=last_month/);
  await expect(periods.getByRole("link", { name: "上個月" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("link", { name: "匯出股東往來 CSV" })).toBeVisible();

  syncedUncategorized("e2e-canvas-todo", "2025-02-07", "Example Canvas Todo", -900);
  await page.goto("/");
  const todo = page.getByRole("region", { name: "要處理的事" });
  await todo.getByRole("link", { name: /筆交易等你確認/ }).click();
  await expect(page).toHaveURL(/\/review$/);
});

test("on a wide screen a conversation's list sits beside the site's sidebar, not in the middle of the page", async ({ page }) => {
  aiProposals("e2e-wide", [{ kind: "category", txn_id: "e2e-none", from_code: "6200", category_code: "6210", reason: "Example" }]);
  await page.setViewportSize({ width: 2000, height: 1000 });
  await page.goto("/command/e2e-wide");
  const side = (await page.locator("aside.side").boundingBox())!;
  const list = (await page.locator("nav.chat-list").boundingBox())!;
  expect(list.x - (side.x + side.width)).toBeLessThanOrEqual(40);
  // The conversation itself stays a readable column, centred in the room beside the list
  const chat = (await page.locator(".chat-main").boundingBox())!;
  expect(chat.width).toBeLessThanOrEqual(760);
  const room = { left: list.x + list.width, right: 2000 };
  expect(Math.abs(chat.x - room.left - (room.right - chat.x - chat.width))).toBeLessThanOrEqual(60);
});
