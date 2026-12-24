import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  addCustomDeadline, addMonths, builtInDeadlines, checkDeadlines, completeDeadline, deleteCustomDeadline, extendDeadline, doneDeadlines, dueStatus, dueText, getDeadline, irsDueDate, nextYear, openDeadlines, reopenDeadline, setDeadlineCategory, type Deadline,
} from "../src/deadlines";
import { said } from "../src/i18n";
import { auditHistory } from "../src/lib/audit";
import { addDays, bizDate } from "../src/lib/util";
import { count, db, freshDb, html, one, post, setSetting } from "./helpers";

beforeEach(freshDb);

const byKey = (key: string) => one<Deadline>("SELECT * FROM deadlines WHERE key = ?", key);
const openAlerts = (ref: string) => env.DB.prepare("SELECT kind, severity, message FROM alerts WHERE ref = ? AND resolved_at IS NULL").bind(ref).all<{ kind: string; severity: string; message: string }>().then((r) => r.results.map((a) => ({ ...a, message: said(a.message) })));

describe("日期計算", () => {
  it("IRS 期限遇週末和華盛頓特區解放日順延", () => {
    expect(irsDueDate("2027-04-15")).toBe("2027-04-15"); // 週四
    expect(irsDueDate("2022-04-15")).toBe("2022-04-18"); // 解放日 4/16 週六 → 週五 4/15 放假
    expect(irsDueDate("2023-04-15")).toBe("2023-04-18"); // 週六；解放日週日 → 週一 4/17 放假
    expect(irsDueDate("2028-04-15")).toBe("2028-04-18"); // 週六；解放日週日 → 週一 4/17 放假
    expect(irsDueDate("2029-04-15")).toBe("2029-04-17"); // 週日；週一 4/16 是解放日
    expect(irsDueDate("2033-10-15")).toBe("2033-10-17"); // 週六
  });

  it("明年同一天；2/29 改 2/28", () => {
    expect(nextYear("2026-07-01")).toBe("2027-07-01");
    expect(nextYear("2028-02-29")).toBe("2029-02-28");
  });

  it("下個月、下一季同一天；那個月沒有這一天就用月底，跨年也對", () => {
    expect(addMonths("2026-11-15", 1)).toBe("2026-12-15");
    expect(addMonths("2026-12-15", 1)).toBe("2027-01-15");
    expect(addMonths("2027-01-31", 1)).toBe("2027-02-28");
    expect(addMonths("2028-01-31", 1)).toBe("2028-02-29");
    expect(addMonths("2026-11-30", 3)).toBe("2027-02-28");
  });

  it("內建期限：5472 從成立那年開始，州年報從成立隔年開始", () => {
    expect(builtInDeadlines("2024-05-20", "2026-11-10").map((d) => [d.key, d.due_date])).toEqual([
      ["form_5472:2025", "2026-04-15"],
      ["form_5472:2026", "2027-04-15"],
      ["wy_annual_report:2026", "2026-05-01"],
      ["wy_annual_report:2027", "2027-05-01"],
    ]);
    expect(builtInDeadlines("2026-03-01", "2026-11-10").map((d) => [d.key, d.due_date])).toEqual([
      ["form_5472:2026", "2027-04-15"],
      ["wy_annual_report:2027", "2027-03-01"],
    ]);
  });
});

describe("每日檢查", () => {
  it("沒填成立日時提醒去設定；填了之後警示消失、產生期限", async () => {
    await checkDeadlines(db(), "2026-03-20");
    expect(await count("alerts WHERE kind = 'setup_formation_date' AND resolved_at IS NULL")).toBe(1);
    expect(await count("deadlines")).toBe(0);
    await setSetting(db(), "formation_date", "2024-05-20");
    await checkDeadlines(db(), "2026-03-20");
    expect(await count("alerts WHERE kind = 'setup_formation_date' AND resolved_at IS NULL")).toBe(0);
    expect(await count("deadlines")).toBe(4);
    await checkDeadlines(db(), "2026-03-20");
    expect(await count("deadlines")).toBe(4); // 重跑不會重複
  });

  it("快到期是 warning，剩 7 天內是 error，逾期換成逾期訊息；同一時間只有一筆", async () => {
    await setSetting(db(), "formation_date", "2024-05-20");
    await checkDeadlines(db(), "2026-03-01");
    const d = (await byKey("form_5472:2025"))!;
    expect(await openAlerts(d.id)).toEqual([]); // 45 天前，還沒到 30 天

    await checkDeadlines(db(), "2026-03-20");
    expect(await openAlerts(d.id)).toMatchObject([{ kind: "deadline", severity: "warning" }]);

    await checkDeadlines(db(), "2026-04-10");
    expect(await openAlerts(d.id)).toMatchObject([{ kind: "deadline_urgent", severity: "error" }]);

    await checkDeadlines(db(), "2026-04-16");
    const a = await openAlerts(d.id);
    expect(a).toMatchObject([{ kind: "deadline_overdue", severity: "error" }]);
    expect(a[0].message).toContain("已經過了");
  });

  it("the 警示 of one due in exactly 7 days does not say there are fewer left", async () => {
    const id = await addCustomDeadline(db(), { title: "網域續約", due_date: "2026-03-27", note: null, repeat_months: 0 }, "2026-03-20");
    expect(await openAlerts(id)).toMatchObject([{ kind: "deadline_urgent", message: "網域續約：到期日 2026-03-27，剩 7 天以內。" }]);
  });

  it("提醒天數可以調整", async () => {
    await setSetting(db(), "formation_date", "2024-05-20");
    await setSetting(db(), "reminder_days", 60);
    await checkDeadlines(db(), "2026-03-01");
    expect(await openAlerts((await byKey("form_5472:2025"))!.id)).toMatchObject([{ kind: "deadline" }]);
  });

  it("期限日期改了但還在同一個階段：警示換成新的日期，不會多一筆", async () => {
    await setSetting(db(), "reminder_days", 60);
    await setSetting(db(), "formation_date", "2024-04-20");
    await checkDeadlines(db(), "2026-03-10");
    const wy = (await byKey("wy_annual_report:2026"))!;
    expect(await openAlerts(wy.id)).toMatchObject([{ kind: "deadline", message: expect.stringContaining("2026-04-01") }]);
    await setSetting(db(), "formation_date", "2024-05-20");
    await checkDeadlines(db(), "2026-03-10");
    expect(await openAlerts(wy.id)).toMatchObject([{ kind: "deadline", message: expect.stringContaining("2026-05-01") }]);
  });

  it("成立日改了：還沒完成的期限跟著改，不該存在的刪掉，已完成的不動", async () => {
    await setSetting(db(), "formation_date", "2024-05-20");
    await checkDeadlines(db(), "2026-03-20");
    await completeDeadline(db(), (await byKey("wy_annual_report:2027"))!.id, "2026-03-20");
    const gone = (await byKey("form_5472:2025"))!.id;
    expect(await openAlerts(gone)).toHaveLength(1);
    await setSetting(db(), "formation_date", "2026-01-10");
    await checkDeadlines(db(), "2026-03-20");
    expect(await byKey("form_5472:2025")).toBeNull(); // 2026 才成立，沒有 2025 年度
    expect(await openAlerts(gone)).toEqual([]); // 刪掉的期限，警示也跟著解除
    expect(await byKey("wy_annual_report:2026")).toBeNull();
    expect((await byKey("wy_annual_report:2027"))!.due_date).toBe("2027-05-01"); // 已完成，不改
    expect((await byKey("form_5472:2026"))!.due_date).toBe("2027-04-15");
  });
});

describe("操作", () => {
  const DAY = "2026-11-10";

  it("每個操作都照給的那一天判斷警示的階段", async () => {
    const once = await addCustomDeadline(db(), { title: "註冊代理人續約", due_date: "2026-03-25", note: null, repeat_months: 0 }, "2026-03-20");
    expect(await openAlerts(once)).toMatchObject([{ kind: "deadline_urgent" }]); // 剩 5 天

    const monthly = await addCustomDeadline(db(), { title: "Figma 訂閱", due_date: "2026-03-25", note: null, repeat_months: 1 }, "2026-03-20");
    await completeDeadline(db(), monthly, "2026-04-20");
    const next = (await one<Deadline>("SELECT * FROM deadlines WHERE title = 'Figma 訂閱' AND done_at IS NULL"))!;
    expect(next.due_date).toBe("2026-04-25");
    expect(await openAlerts(next.id)).toMatchObject([{ kind: "deadline", severity: "warning" }]); // 下一期剩 5 天
    expect(await openAlerts(once)).toMatchObject([{ kind: "deadline_overdue" }]); // 同一次更新，其他事項也照那一天

    await completeDeadline(db(), once, "2026-04-20");
    expect(await openAlerts(once)).toEqual([]);
    await reopenDeadline(db(), once, "2026-04-21");
    expect(await openAlerts(once)).toMatchObject([{ kind: "deadline_overdue" }]);
    await deleteCustomDeadline(db(), once, "2026-04-21");
    expect(await openAlerts(once)).toEqual([]);

    await setSetting(db(), "formation_date", "2024-05-20");
    await checkDeadlines(db(), "2027-04-10");
    const f = (await byKey("form_5472:2026"))!;
    expect(await openAlerts(f.id)).toMatchObject([{ kind: "deadline_urgent" }]);
    await extendDeadline(db(), f.id, "2027-04-10");
    expect(await openAlerts(f.id)).toEqual([]); // 延到 10 月 15 日，離開提醒期
  });

  it("完成後警示消失、改回未完成會再出現", async () => {
    await setSetting(db(), "formation_date", "2024-05-20");
    const id = await addCustomDeadline(db(), { title: "註冊代理人續約", due_date: addDays(DAY, 2), note: null, repeat_months: 0 }, DAY);
    expect(await openAlerts(id)).toMatchObject([{ kind: "deadline_urgent" }]);
    await completeDeadline(db(), id, DAY);
    expect(await openAlerts(id)).toEqual([]);
    expect(await count("audit_log WHERE entity = 'deadline' AND entity_id = ? AND action = 'complete'", id)).toBe(1);
    await reopenDeadline(db(), id, DAY);
    expect(await openAlerts(id)).toMatchObject([{ kind: "deadline_urgent" }]);
  });

  it("每年重複的自訂期限：完成後產生明年的", async () => {
    const id = await addCustomDeadline(db(), { title: "網域續約", due_date: "2026-12-01", note: "Cloudflare", repeat_months: 12 }, DAY);
    await completeDeadline(db(), id, DAY);
    await completeDeadline(db(), id, DAY); // 重按不會再產生一筆
    expect(await count("deadlines WHERE title = '網域續約' AND due_date = '2027-12-01' AND done_at IS NULL AND repeat_yearly = 1")).toBe(1);
  });

  it("每月、每季重複：完成後排好下一期，重複方式不對會擋下", async () => {
    const m = await addCustomDeadline(db(), { title: "Figma 訂閱", due_date: "2027-01-31", note: "$15/月", repeat_months: 1 }, DAY);
    await completeDeadline(db(), m, DAY);
    expect(await count("deadlines WHERE title = 'Figma 訂閱' AND due_date = '2027-02-28' AND done_at IS NULL AND repeat_months = 1")).toBe(1);
    const q = await addCustomDeadline(db(), { title: "季度檢查", due_date: "2026-12-01", note: null, repeat_months: 3 }, DAY);
    await completeDeadline(db(), q, DAY);
    expect(await count("deadlines WHERE title = '季度檢查' AND due_date = '2027-03-01' AND repeat_months = 3")).toBe(1);
    await expect(addCustomDeadline(db(), { title: "x", due_date: "2026-12-01", note: null, repeat_months: 2 }, DAY)).rejects.toThrow("重複方式");
  });

  it("每月的事項只在最後 7 天提醒、不標紅，逾期才標紅", async () => {
    const far = await addCustomDeadline(db(), { title: "訂閱 A", due_date: addDays(DAY, 20), note: null, repeat_months: 1 }, DAY);
    const near = await addCustomDeadline(db(), { title: "訂閱 B", due_date: addDays(DAY, 3), note: null, repeat_months: 1 }, DAY);
    const late = await addCustomDeadline(db(), { title: "訂閱 C", due_date: addDays(DAY, -1), note: null, repeat_months: 1 }, DAY);
    expect(await openAlerts(far)).toEqual([]);
    expect(await openAlerts(near)).toMatchObject([{ kind: "deadline", severity: "warning" }]);
    expect(await openAlerts(late)).toMatchObject([{ kind: "deadline_overdue", severity: "error" }]);
  });

  it("5472 延期改成 10 月 15 日；其他期限不能延期", async () => {
    await setSetting(db(), "formation_date", "2024-05-20");
    await checkDeadlines(db(), DAY);
    const d = (await byKey("form_5472:2026"))!;
    await extendDeadline(db(), d.id, DAY);
    expect(await getDeadline(db(), d.id)).toMatchObject({ due_date: "2027-10-15", extended: 1 });
    await checkDeadlines(db(), DAY);
    expect((await byKey("form_5472:2026"))!.due_date).toBe("2027-10-15"); // 每日檢查不會改回 4 月
    await expect(extendDeadline(db(), (await byKey("wy_annual_report:2027"))!.id, DAY)).rejects.toThrow("只有 Form 5472");
  });

  it("只能刪自訂期限", async () => {
    await setSetting(db(), "formation_date", "2024-05-20");
    await checkDeadlines(db(), DAY);
    await expect(deleteCustomDeadline(db(), (await byKey("form_5472:2026"))!.id, DAY)).rejects.toThrow("不能刪除");
    const id = await addCustomDeadline(db(), { title: "x", due_date: addDays(DAY, 1), note: null, repeat_months: 0 }, DAY);
    expect(await openAlerts(id)).toHaveLength(1);
    await deleteCustomDeadline(db(), id, DAY);
    expect(await getDeadline(db(), id)).toBeNull();
    expect(await openAlerts(id)).toEqual([]);
  });
});

// Two presses of the same button at the same moment (a double click, two tabs): each reads the 提醒事項 before either
// writes, so only a condition the write itself holds keeps the second from doing it again.
describe("同時按兩次", () => {
  const DAY = "2026-11-20";
  const audits = (action: string, id: string) => count("audit_log WHERE entity = 'deadline' AND action = ? AND entity_id = ?", action, id);

  it("完成：每月的事項只排一次下一期，只記一筆完成", async () => {
    const id = await addCustomDeadline(db(), { title: "網域", due_date: "2026-12-01", note: null, repeat_months: 1 }, DAY);
    await Promise.all([completeDeadline(db(), id, DAY), completeDeadline(db(), id, DAY)]);
    expect(await count("deadlines WHERE title = '網域' AND done_at IS NULL")).toBe(1);
    expect(await audits("complete", id)).toBe(1);
  });

  it("改回未完成、延期、改類別、刪除：都只做一次、只記一筆", async () => {
    const id = await addCustomDeadline(db(), { title: "網域", due_date: "2026-12-01", note: null, repeat_months: 0 }, DAY);
    await completeDeadline(db(), id, DAY);
    await Promise.all([reopenDeadline(db(), id, DAY), reopenDeadline(db(), id, DAY)]);
    expect(await audits("reopen", id)).toBe(1);

    await Promise.all([setDeadlineCategory(db(), id, "renewal"), setDeadlineCategory(db(), id, "renewal")]);
    expect(await audits("categorize", id)).toBe(1);

    await Promise.all([deleteCustomDeadline(db(), id, DAY), deleteCustomDeadline(db(), id, DAY)]);
    expect(await audits("delete", id)).toBe(1);

    await setSetting(db(), "formation_date", "2024-05-20");
    await checkDeadlines(db(), DAY);
    const f = (await byKey("form_5472:2026"))!;
    await Promise.all([extendDeadline(db(), f.id, DAY), extendDeadline(db(), f.id, DAY)]);
    expect(await getDeadline(db(), f.id)).toMatchObject({ due_date: "2027-10-15", extended: 1 });
    expect(await audits("extend", f.id)).toBe(1);
  });

  it("每個操作的紀錄：改了什麼、改之前是什麼；刪除記下整筆", async () => {
    const id = await addCustomDeadline(db(), { title: "網域", due_date: "2026-12-01", note: "Cloudflare", repeat_months: 12, category: "renewal" }, DAY);
    await completeDeadline(db(), id, DAY);
    await reopenDeadline(db(), id, DAY);
    await setDeadlineCategory(db(), id, "other");
    await deleteCustomDeadline(db(), id, DAY);
    await setSetting(db(), "formation_date", "2024-05-20");
    await checkDeadlines(db(), DAY);
    const f = (await byKey("form_5472:2026"))!;
    await extendDeadline(db(), f.id, DAY);

    const entries = async (entityId: string) =>
      (await auditHistory(db(), "deadline", entityId)).reverse().map((r) => [r.action, r.before_json && JSON.parse(r.before_json), r.after_json && JSON.parse(r.after_json)]);
    expect(await entries(id)).toEqual([
      ["create", null, { id, key: null, kind: "custom", title: "網域", due_date: "2026-12-01", note: "Cloudflare", repeat_months: 12, category: "renewal", payee_norm: null }],
      ["complete", { done_at: null }, { done_at: expect.any(String) }],
      ["reopen", { done_at: expect.any(String) }, { done_at: null }],
      ["categorize", { category: "renewal" }, { category: "other" }],
      ["delete", { id, key: null, kind: "custom", title: "網域", due_date: "2026-12-01", note: "Cloudflare", repeat_yearly: 1, repeat_months: 12, category: "other", payee_norm: null, extended: 0, notified_level: null, notified_at: null, done_at: null, created_at: expect.any(String) }, null],
    ]);
    expect(await entries(f.id)).toEqual([["extend", { due_date: "2027-04-15" }, { due_date: "2027-10-15" }]]);
  });
});

describe("網頁", () => {

  it("設定成立日 → 期限頁列出內建期限；總覽的警示可以直接標記完成", async () => {
    const res = await post("/settings", { owner_names: "", large_amount: "5000", confidence_threshold: "0.85", ai_trust_min_confirmed: "2", formation_date: "2024-05-20", reminder_days: "30" });
    expect(res.status).toBe(303);
    expect((await post("/settings", { large_amount: "5000", confidence_threshold: "0.85", ai_trust_min_confirmed: "2", formation_date: "2999-01-01" })).status).toBe(400);
    const page = await html("/deadlines");
    expect(page).toContain("Form 5472");
    expect(page).toContain("懷俄明州年報");

    expect((await post("/deadlines", { title: "註冊代理人續約", due_date: addDays(bizDate(), 2), note: "", repeat_months: "12" })).status).toBe(303);
    expect((await post("/deadlines", { title: "Notion", due_date: addDays(bizDate(), 20), note: "", repeat_months: "1" })).status).toBe(303);
    expect((await post("/deadlines", { title: "舊表單", due_date: addDays(bizDate(), 40), note: "", repeat_yearly: "1" })).status).toBe(303);
    expect((await post("/deadlines", { title: "x", due_date: addDays(bizDate(), 40), note: "", repeat_months: "7" })).status).toBe(400);
    expect(await count("deadlines WHERE title = 'Notion' AND repeat_months = 1")).toBe(1);
    expect(await count("deadlines WHERE title = '舊表單' AND repeat_months = 12")).toBe(1);
    expect(await html("/deadlines")).toContain("每月");
    const d = (await one<Deadline>("SELECT * FROM deadlines WHERE kind = 'custom' AND title = '註冊代理人續約'"))!;
    const home = await html("/");
    expect(home).toContain(`hx-post="/deadlines/${d.id}/done"`);
    expect(home).toContain("近期提醒事項");

    // From 總覽 an empty answer removes the 警示; from the 提醒事項 page the page itself comes back
    const done = await post(`/deadlines/${d.id}/done`, { from: "overview" }, { headers: { "HX-Request": "true" } });
    expect([done.status, done.headers.get("HX-Redirect"), await done.text()]).toEqual([200, null, ""]);
    expect((await post(`/deadlines/${d.id}/done`)).headers.get("Location")).toBe("/deadlines");
    expect((await getDeadline(db(), d.id))!.done_at).not.toBeNull();
    expect(await html("/")).not.toContain(`hx-post="/deadlines/${d.id}/done"`);
    expect(await html("/deadlines")).toContain("已完成");

    expect((await post("/deadlines", { title: "", due_date: "2026-11-12" })).status).toBe(400);
    expect((await post("/deadlines/nope/done", {})).status).toBe(404);
  });
});

describe("提醒事項有多急：標籤、警示、信件用同一個判斷", () => {
  const TODAY = "2026-03-01";
  /** A custom 提醒事項 due in `days` days, added (and completed if `done`) on TODAY; titled by its name. */
  const mk = async (title: string, days: number, repeat = 0, done = false) => {
    const id = await addCustomDeadline(db(), { title, due_date: addDays(TODAY, days), note: null, repeat_months: repeat }, TODAY);
    if (done) await completeDeadline(db(), id, TODAY);
    return id;
  };

  it("剩餘天數的文字", () => {
    expect(dueText("2026-03-11", TODAY)).toBe("還有 10 天");
    expect(dueText(TODAY, TODAY)).toBe("今天到期");
    expect(dueText("2026-02-26", TODAY)).toBe("逾期 3 天");
  });

  it("顏色跟著「到期前幾天開始提醒」的設定，不是寫死 30 天", async () => {
    const id = await mk("d45", 45);
    const d = (await getDeadline(db(), id))!;
    expect(dueStatus(d, TODAY, 30)).toEqual({ days: 45, level: null, text: "還有 45 天", tone: "" });
    expect(dueStatus(d, TODAY, 60)).toEqual({ days: 45, level: "deadline", text: "還有 45 天", tone: "warn" });

    // 設定 60 天：警示和清單上的顏色一致
    await setSetting(db(), "reminder_days", 60);
    await checkDeadlines(db(), TODAY);
    expect(await openAlerts(id)).toMatchObject([{ kind: "deadline", severity: "warning" }]);
    expect((await openDeadlines(db(), TODAY))[0].due).toMatchObject({ level: "deadline", tone: "warn" });
    await setSetting(db(), "reminder_days", 30);
    await checkDeadlines(db(), TODAY);
    expect(await openAlerts(id)).toEqual([]);
    expect((await openDeadlines(db(), TODAY))[0].due).toMatchObject({ level: null, tone: "" });
  });

  it("每個階段的顏色；每月的事項只在最後 7 天標黃、逾期才標紅", async () => {
    await mk("over", -2);
    await mk("today", 0);
    await mk("urgent", 7);
    await mk("soon", 8);
    await mk("far", 31);
    await mk("m-over", -1, 1);
    await mk("m-today", 0, 1);
    await mk("m-week", 7, 1);
    await mk("m-far", 8, 1);
    await mk("done", 3, 0, true);
    const open = await openDeadlines(db(), TODAY);
    expect(Object.fromEntries(open.map((d) => [d.title, d.due.tone]))).toEqual({
      over: "err", today: "err", urgent: "err", soon: "warn", far: "",
      "m-over": "err", "m-today": "warn", "m-week": "warn", "m-far": "",
    });
    expect(open.map((d) => d.due.days)).toEqual([...open.map((d) => d.due.days)].sort((a, b) => a - b)); // 快到期的在前
    expect((await openDeadlines(db(), TODAY, 2)).map((d) => d.title)).toEqual(["over", "m-over"]);
    expect((await doneDeadlines(db())).map((d) => d.title)).toEqual(["done"]);
  });

  it("提醒事項頁和總覽的標籤跟著設定變色", async () => {
    // The pages judge as of the real today, so the 提醒事項 is added on it too.
    await addCustomDeadline(db(), { title: "網域續約", due_date: addDays(bizDate(), 45), note: null, repeat_months: 0 }, bizDate());
    for (const path of ["/deadlines", "/"]) expect(await html(path), path).toContain('<span class="chip ">還有 45 天</span>');
    await setSetting(db(), "reminder_days", 60);
    for (const path of ["/deadlines", "/"]) expect(await html(path), path).toContain('<span class="chip warn">還有 45 天</span>');
  });
});
