import { expect, test } from "@playwright/test";
import { PRESETS } from "../src/command/presets";

test("a reminder added in the dialog is listed and survives a reload", async ({ page }) => {
  await page.goto("/deadlines");
  await page.getByRole("button", { name: "＋ 新增提醒事項" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("項目").fill("Registered agent renewal");
  await dialog.getByLabel("到期日").fill("2030-06-01");
  await dialog.getByRole("button", { name: "新增", exact: true }).click();

  // The dialog's answer makes htmx load the whole page (HX-Redirect): wait for it, so the reload below does not cut it
  // off. The title is matched whole: another test's 提醒事項 may contain it (Example registered agent renewal).
  await page.waitForURL(/\/deadlines\?category=/);
  await expect(page.getByText("Registered agent renewal", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText("Registered agent renewal", { exact: true })).toBeVisible();
});

test("a write from another origin is refused", async ({ request }) => {
  const res = await request.post("/deadlines", {
    headers: { Origin: "https://attacker.example" },
    form: { title: "Planted from another site", due_date: "2030-06-01" },
  });
  expect(res.status()).toBe(403);

  const page = await request.get("/deadlines");
  expect(await page.text()).not.toContain("Planted from another site");
});

test("/command?preset=detect-renewals opens the AI 指令 with the 偵測續約 常用指令 in the message box, sending nothing; the 提醒事項 page does not link to it", async ({ page }) => {
  const renewals = PRESETS.find((p) => p.id === "detect-renewals")!;
  const sent: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET") sent.push(`${r.method()} ${r.url()}`);
  });

  await page.goto("/deadlines");
  await expect(page.getByRole("button", { name: "＋ 新增提醒事項" })).toBeVisible();
  await expect(page.getByRole("link", { name: /偵測續約/ })).toHaveCount(0);

  await page.goto("/command?preset=detect-renewals");
  await expect(page.getByRole("textbox", { name: "訊息" })).toHaveValue(renewals.prompt);
  expect(sent).toEqual([]);
});
