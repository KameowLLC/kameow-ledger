import { beforeEach, describe, expect, it } from "vitest";
import { addCustomDeadline, checkDeadlines, setDeadlineCategory, type Deadline } from "../src/deadlines";
import { upsertSourceTxn } from "../src/ledger/write";

import { addDays as addDaysIso, bizDate as bizToday } from "../src/lib/util";
import { nextDueAfter, summarizePayees } from "../src/reminders-ai";
import { listSubscriptions } from "../src/reports/subscriptions";
import { categorise, count, db, freshDb, html, one, post, setSetting, src } from "./helpers";

beforeEach(freshDb);

const TODAY = "2026-11-11";
const spend = (payee: string, date: string, cents: number, code = "6200") =>
  upsertSourceTxn(db(), src({ payee_raw: payee, description: payee, date, amount_cents: -cents })).then((t) =>
    categorise(t.id, code, { review: "needs_review" }),
  );

async function seed() {
  for (const d of ["2026-08-16", "2026-09-16", "2026-10-16"]) await spend("Figma", d, 1500);
  await spend("Northwest Registered Agent", "2026-08-05", 12500, "6050");
  await spend("Blue Bottle Coffee", "2026-10-20", 679, "6120");
  await spend("Transfer to Treasury", "2026-08-12", 1_000_000, "8000"); // an internal transfer does not count
}

describe("訂閱清單（從交易算）", () => {
  it("每月扣款、至少 3 筆、最近還在扣的才算；合計用最近一次的金額，金額變了會標出來", async () => {
    await seed();
    for (const d of ["2026-08-02", "2026-09-02", "2026-10-02"]) await spend("GitHub", d, 2000);
    await spend("GitHub", "2026-11-02", 2500); // 漲價
    for (const d of ["2026-03-01", "2026-04-01", "2026-05-01"]) await spend("Old Tool", d, 900); // 已經停扣
    for (const d of ["2026-10-01", "2026-11-01"]) await spend("New Tool", d, 700); // 才 2 筆

    const { items, monthly_cents } = await listSubscriptions(db(), TODAY);
    expect(items.map((x) => x.payee)).toEqual(["GITHUB", "FIGMA"]); // 金額大的在前
    expect(items[0]).toMatchObject({ count: 4, last_date: "2026-11-02", last_cents: 2500, prev_cents: 2000, category_code: "6200" });
    expect(items[1]).toMatchObject({ count: 3, last_cents: 1500, prev_cents: null });
    expect(monthly_cents).toBe(4000);
  });
});

// What the AI makes of these payees, and the 提案 it makes, is in test/renewals.test.ts.
describe("偵測續約", () => {
  it("下一期從最後一次扣款往後推，已經過的日期會再往後", () => {
    expect(nextDueAfter("2026-10-16", 1, TODAY)).toBe("2026-11-16");
    expect(nextDueAfter("2026-08-05", 1, TODAY)).toBe("2026-12-05");
    expect(nextDueAfter("2026-08-05", 12, TODAY)).toBe("2027-08-05");
  });

  it("只送不常發生的支出給 AI：每月的訂閱、內部轉帳都不送", async () => {
    await seed();
    const ps = await summarizePayees(db(), TODAY);
    expect(ps.map((p) => p.payee).sort()).toEqual(["BLUE BOTTLE COFFEE", "NORTHWEST REGISTERED AGENT"]);
    expect(ps.find((p) => p.payee.startsWith("NORTHWEST"))).toMatchObject({ count: 1, median_gap_days: null, last_date: "2026-08-05", last_amount_usd: 125 });
  });

  it("類別：內建期限是報稅、不能改；自訂的可以改；訂閱不是提醒事項的類別", async () => {
    await setSetting(db(), "formation_date", "2024-05-20");
    await checkDeadlines(db(), TODAY);
    expect(await count("deadlines WHERE kind != 'custom' AND category != 'tax'")).toBe(0);
    const builtIn = (await one<Deadline>("SELECT * FROM deadlines WHERE kind = 'form_5472'"))!;
    await expect(setDeadlineCategory(db(), builtIn.id, "other")).rejects.toThrow("不能改");
    const id = await addCustomDeadline(db(), { title: "網域", due_date: "2027-02-03", note: null, repeat_months: 12 }, TODAY);
    expect((await one<Deadline>("SELECT * FROM deadlines WHERE id = ?", id))!.category).toBe("other");
    await setDeadlineCategory(db(), id, "renewal");
    expect((await one<Deadline>("SELECT * FROM deadlines WHERE id = ?", id))!.category).toBe("renewal");
    await expect(setDeadlineCategory(db(), id, "subscription")).rejects.toThrow("類別不對");
    await expect(addCustomDeadline(db(), { title: "x", due_date: "2027-02-03", note: null, repeat_months: 1, category: "subscription" }, TODAY)).rejects.toThrow("類別不對");
  });
});

describe("網頁", () => {

  it("分頁籤依類別篩選；訂閱分頁籤是唯讀清單；表單收在頁首按鈕後面", async () => {
    await setSetting(db(), "formation_date", "2024-05-20");
    await checkDeadlines(db(), bizToday());
    expect((await post("/deadlines", { title: "網域續約", due_date: "2027-02-03", note: "", repeat_months: "12", category: "renewal" })).status).toBe(303);
    expect((await post("/deadlines", { title: "x", due_date: "2026-12-16", note: "", repeat_months: "1", category: "subscription" })).status).toBe(400);

    // 新增表單在彈出視窗裡：按頁首的「新增提醒事項」才打開；從別頁連過來（?new=1）就自動打開，並帶入目前的類別
    const list = await html("/deadlines");
    expect(list).toContain('data-open="dlg-deadline"');
    expect(list).not.toContain("data-autoopen");
    const form = await html("/deadlines?new=1&category=renewal");
    expect(form).toContain('data-autoopen="1"');
    expect(form).toMatch(/<option value="renewal" selected/);

    const renewals = await html("/deadlines?category=renewal");
    expect(renewals).toContain("網域續約");
    expect(renewals).not.toContain("Form 5472 +");
    const tax = await html("/deadlines?category=tax");
    expect(tax).toContain("Form 5472 +");
    expect(tax).not.toContain("網域續約");

    // Each button, and a new 類別, leads back to the tab it was pressed on
    const d = (await one<Deadline>("SELECT * FROM deadlines WHERE title = '網域續約'"))!;
    const on = "http://localhost/deadlines?category=renewal";
    const sent = (action: string, headers: Record<string, string>, form = {}) => post(`/deadlines/${d.id}/${action}`, form, { headers });
    expect((await sent("done", { "HX-Request": "true", "HX-Current-URL": on })).headers.get("HX-Redirect")).toBe("/deadlines?category=renewal");
    expect((await sent("reopen", { Referer: on })).headers.get("Location")).toBe("/deadlines?category=renewal");
    expect((await sent("category", { Referer: on }, { category: "other" })).headers.get("Location")).toBe("/deadlines?category=renewal");
    expect(await count("deadlines WHERE id = ? AND category = 'other'", d.id)).toBe(1);
    // An address that is not this page's, or not this site's, is not gone to
    for (const Referer of ["http://localhost/", "https://evil.example.com/deadlines?category=tax", "nonsense"]) expect((await sent("done", { Referer })).headers.get("Location"), Referer).toBe("/deadlines");
    await sent("reopen", {});

    // 訂閱分頁籤：從交易算出來，沒有「完成」按鈕，也沒有提醒事項
    const t = bizToday();
    for (const n of [70, 40, 10]) await spend("Figma", addDaysIso(t, -n), 1500);
    const subs = await html("/deadlines?category=subscription");
    expect(subs).toContain("Figma");
    expect(subs).toContain("每月合計");
    expect(subs).toContain("$15.00");
    expect(subs).not.toContain("網域續約");
    expect(subs).not.toContain("/done");
  });
});
