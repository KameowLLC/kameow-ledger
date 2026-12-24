import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { buildArchiveMail, sendArchiveEmail, storeArchive } from "../src/archive-email";
import { runDaily } from "../src/jobs";
import { memoryMercury } from "../src/sync/mercury-source";
import { upsertSourceTxn } from "../src/ledger/write";
import { isLocked } from "../src/ledger/periods";
import { alertTarget, conditionHolds } from "../src/alerts";
import { msg, said } from "../src/i18n";

import { addDays } from "../src/lib/util";
import { addCustomDeadline, checkDeadlines, completeDeadline, extendDeadline } from "../src/deadlines";
import { buildReminderMail, sendReminderEmail } from "../src/reminder-email";
import { buildStatus } from "../src/status-email";
import { brokenMail, envWith, mailer } from "./env";
import { bankReports, categorise, count, db, fakeAi, freshDb, html, lock, one, post, setSetting, src } from "./helpers";

beforeEach(freshDb);

const T0 = "2026-06-01";
/** A custom 提醒事項 added on T0 (or the given day) the way the site adds one. Returns its ID. */
const reminder = (title: string, due: string, repeat = 0, note: string | null = null, today = T0) =>
  addCustomDeadline(db(), { title, due_date: due, note, repeat_months: repeat }, today);
const builtIn = async (key: string) => (await one<{ id: string }>("SELECT id FROM deadlines WHERE key = ?", key))!.id;

describe("提醒事項通知信", () => {
  it("沒設定寄信或關掉時不寄；沒有事項進入新階段時不寄", async () => {
    await reminder("網域續約", addDays(T0, 20));
    expect(await sendReminderEmail(env, T0)).toMatchObject({ sent: false, reason: "not_configured" });
    const { sent, E } = mailer();
    await setSetting(db(), "reminder_email", false);
    expect(await sendReminderEmail(E, T0)).toMatchObject({ sent: false, reason: "off" });
    await setSetting(db(), "reminder_email", true);
    expect(await sendReminderEmail(E, addDays(T0, -30))).toMatchObject({ sent: false, reason: "nothing_due" }); // 還有 50 天
    expect(sent).toHaveLength(0);
  });

  it("進入提醒期、剩 7 天、逾期各寄一次；同一階段不重複；逾期每 7 天再寄", async () => {
    const { sent, E } = mailer();
    const due = addDays(T0, 20);
    await reminder("網域續約 <b>x</b>", due, 0, "Cloudflare，$12/年");

    expect(await sendReminderEmail(E, T0)).toMatchObject({ sent: true, count: 1 });
    expect(sent[0]).toMatchObject({ to: "me@example.com", subject: "Ledger Book 提醒：網域續約 <b>x</b>（還有 20 天）" });
    expect(sent[0].text).toContain(`${due} 網域續約 <b>x</b>（還有 20 天）：Cloudflare，$12/年`);
    expect(sent[0].text).toContain("打開提醒事項：https://ledger.example.com/deadlines");
    expect(sent[0].html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(await sendReminderEmail(E, T0)).toMatchObject({ sent: false, reason: "nothing_due" }); // 同一天再跑不會再寄

    expect(await sendReminderEmail(E, addDays(T0, 5))).toMatchObject({ sent: false, reason: "nothing_due" });
    expect(await sendReminderEmail(E, addDays(T0, 14))).toMatchObject({ sent: true }); // 剩 6 天
    expect(sent[1].subject).toContain("還有 6 天");
    expect(sent[1].text).toContain("7 天內到期");
    expect(await sendReminderEmail(E, addDays(T0, 20))).toMatchObject({ sent: false }); // 當天到期，還是同一階段

    expect(await sendReminderEmail(E, addDays(T0, 21))).toMatchObject({ sent: true });
    expect(sent[2].subject).toContain("逾期 1 天");
    expect(await sendReminderEmail(E, addDays(T0, 25))).toMatchObject({ sent: false });
    expect(await sendReminderEmail(E, addDays(T0, 28))).toMatchObject({ sent: true });
    expect(sent[3].subject).toContain("逾期 8 天");
    expect(sent).toHaveLength(4);
  });

  it("多件合成一封；每月重複的只在最後 7 天通知；完成的不寄", async () => {
    const { sent, E } = mailer();
    const a = await reminder("註冊代理人續約", addDays(T0, 3));
    await reminder("商業保險", addDays(T0, 25));
    const c = await reminder("過期的事", addDays(T0, -2));
    await reminder("每月對帳", addDays(T0, 20), 1);
    await completeDeadline(db(), await reminder("已完成", addDays(T0, 3)), T0);

    expect(await sendReminderEmail(E, T0)).toMatchObject({ sent: true, count: 3 });
    expect(sent[0].subject).toBe("Ledger Book 提醒：3 件事項，其中 1 件已逾期");
    expect(sent[0].text.indexOf("已經逾期")).toBeLessThan(sent[0].text.indexOf("7 天內到期"));
    expect(sent[0].text).not.toContain("每月對帳");
    expect(sent[0].text).not.toContain("已完成");
    // 15 天後：前兩件辦完了，商業保險還在同一階段，只有每月對帳（剩 5 天）要通知
    for (const id of [a, c]) await completeDeadline(db(), id, addDays(T0, 15));
    expect(await sendReminderEmail(E, addDays(T0, 15))).toMatchObject({ sent: true, count: 1 });
    expect(sent[1].subject).toContain("每月對帳");
  });

  it("主旨用公司名稱；寄信失敗不記紀錄", async () => {
    const { sent, E } = mailer();
    await setSetting(db(), "company_name", "Acme LLC");
    await reminder("年報", addDays(T0, 10));
    await expect(sendReminderEmail(envWith(brokenMail), T0)).rejects.toThrow("E_SENDER_NOT_VERIFIED");
    expect(await sendReminderEmail(E, T0)).toMatchObject({ sent: true, count: 1 }); // 沒寄出的不算寄過
    expect(sent[0].subject).toBe("Acme LLC 提醒：年報（還有 10 天）");
  });

  it("延期離開提醒期後紀錄清掉，回到提醒期會再通知", async () => {
    const { sent, E } = mailer();
    await setSetting(db(), "formation_date", "2025-06-10");
    await checkDeadlines(db(), "2027-04-05");
    const f = await builtIn("form_5472:2026");
    expect(await sendReminderEmail(E, "2027-04-05")).toMatchObject({ sent: true, count: 1 }); // 4/15 到期，剩 10 天
    await extendDeadline(db(), f, "2027-04-06"); // 延到 10/15
    expect(await sendReminderEmail(E, "2027-04-06")).toMatchObject({ sent: false, reason: "nothing_due" });
    await completeDeadline(db(), await builtIn("wy_annual_report:2027"), "2027-05-20");
    expect(await sendReminderEmail(E, "2027-10-05")).toMatchObject({ sent: true, count: 1 }); // 再次進入提醒期
    expect(sent.map((m) => m.subject)).toEqual(Array(2).fill("Ledger Book 提醒：2026 年度 Form 5472 + Form 1120（pro forma）（還有 10 天）"));
  });

  it("組信只是讀：組兩次一樣，沒寄出就不算寄過", async () => {
    const { sent, E } = mailer();
    await reminder("網域續約", addDays(T0, 20));
    const first = await buildReminderMail(db(), T0);
    expect(first).toMatchObject({ subject: "Ledger Book 提醒：網域續約（還有 20 天）" });
    expect(await buildReminderMail(db(), T0)).toEqual(first);
    expect(await sendReminderEmail(E, T0)).toMatchObject({ sent: true, count: 1 });
    expect(sent.map((m) => m.subject)).toEqual([first!.subject]);
    expect(await buildReminderMail(db(), T0)).toBeNull(); // 寄出後才記下
  });

  it("開著通知信時，提醒事項的警示不會讓狀態信每天寄；關掉就會", async () => {
    await conditionHolds(db(), "deadline", "d1", "網域續約：到期日快到了");
    expect(await buildStatus(env, "2026-03-17")).toMatchObject({ attention: false, subject: "Ledger Book：1 件要處理（2026-03-17）" });
    await setSetting(db(), "reminder_email", false);
    expect((await buildStatus(env, "2026-03-17")).attention).toBe(true);
    await setSetting(db(), "reminder_email", true);
    await conditionHolds(db(), "balance_mismatch", "chk", "餘額不一致");
    expect((await buildStatus(env, "2026-03-17")).attention).toBe(true);
  });

  it("每日排程會寄通知信，同一天跑兩次只寄一封", async () => {
    const { sent, E } = mailer();
    await setSetting(db(), "email_mode", "off");
    const { bizDate } = await import("../src/lib/util");
    await reminder("網域續約", addDays(bizDate(), 3), 0, null, bizDate());
    const deps = { fetch: (async () => Response.json({ accounts: [] })) as typeof fetch, mercury: memoryMercury(), ai: fakeAi({ classifier: async () => ({ model: "m", results: [] }) }) };
    await runDaily(E, deps);
    await runDaily(E, deps);
    expect(sent.map((m) => m.subject)).toEqual(["Ledger Book 提醒：網域續約（還有 3 天）"]);
    expect(await count("sync_runs WHERE job = 'reminder_email' AND status = 'ok'")).toBe(2);
  });
});

describe("關帳封存信", () => {
  const add = async (date: string, cents: number, code: string, payee: string) => {
    const t = await upsertSourceTxn(db(), src({ date, amount_cents: cents, payee_raw: payee }));
    await categorise(t.id, code);
  };
  async function seed() {
    await add("2026-03-05", 500_000, "4000", "Stripe");
    await add("2026-03-10", -4_900, "6200", "GitHub, Inc.");
    await add("2026-03-12", -30_000, "6030", "Upwork");
    await add("2026-04-02", -1_000, "6200", "下個月的");
    // Closing needs every bank account to agree with the bank now: the bank reports what the ledger holds.
    await bankReports("chk", 464_100);
    await bankReports("sav", 0);
  }

  it("關帳成功就寄：內文有當月損益和月底餘額，附交易和損益 CSV；重按不會再寄", async () => {
    const { sent, E } = mailer();
    await seed();
    expect((await post("/periods/2026-03/lock", {}, { env: E })).status).toBe(303);
    expect(await isLocked(db(), "2026-03")).toBe(true);
    expect(sent).toHaveLength(1);
    const m = sent[0];
    expect(m.subject).toBe("Ledger Book：2026-03 已關帳");
    expect(m.text).toContain("2026-03 損益（3 筆已入帳交易）");
    expect(m.text).toContain("收入 $5,000.00、費用 $349.00、淨利 $4,651.00");
    expect(m.text).toContain("費用｜6030 外包服務：$300.00（1 筆）");
    expect(m.text).toContain("2026-03-31 帳上餘額");
    expect(m.text).toContain("Checking：$4,651.00"); // 不含 4 月那筆
    expect(m.text).toContain("https://ledger.example.com/reports?from=2026-03-01&to=2026-03-31");
    expect(m.attachments!.map((a) => [a.filename, a.type, a.disposition])).toEqual([["transactions-2026-03.csv", "text/csv", "attachment"], ["pnl-2026-03.csv", "text/csv", "attachment"]]);
    const [txns, pnl] = m.attachments!.map((a) => a.content);
    expect(txns.split("\r\n").filter(Boolean)).toHaveLength(4); // 標題 + 3 筆
    expect(txns).toContain('"GitHub, Inc."');
    expect(txns).not.toContain("下個月的");
    expect(pnl).toContain("total,,net,,4651.00");

    expect((await post("/periods/2026-03/lock", {}, { env: E })).status).toBe(303); // 已經關了
    expect(sent).toHaveLength(1);
    expect(await count("sync_runs WHERE job = 'archive_email' AND status = 'ok'")).toBe(1);
  });

  it("設定關掉就不自動寄，但關帳頁的按鈕可以補寄；沒關帳的月份不寄", async () => {
    const { sent, E } = mailer();
    await seed();
    await setSetting(db(), "archive_email", false);
    await setSetting(db(), "company_name", "Acme LLC");
    await post("/periods/2026-03/lock", {}, { env: E });
    expect(sent).toHaveLength(0);
    const page = await html("/periods", { env: E });
    expect(page).toContain('hx-post="/periods/2026-03/archive-email"');
    expect(page).not.toContain('hx-post="/periods/2026-04/archive-email"');
    expect(await (await post("/periods/2026-03/archive-email", {}, { env: E })).text()).toContain("已寄出：Acme LLC：2026-03 已關帳");
    expect(sent).toHaveLength(1);
    expect(await (await post("/periods/2026-04/archive-email", {}, { env: E })).text()).toContain("還沒關帳");
    expect(await sendArchiveEmail(env, "2026-03")).toMatchObject({ sent: false, reason: "not_configured" });
    // 沒設定寄信時關帳頁沒有按鈕
    expect(await html("/periods")).not.toContain("archive-email");
  });

  it("寄信失敗不影響關帳，會記一筆警示", async () => {
    await seed();
    expect((await post("/periods/2026-03/lock", {}, { env: envWith(brokenMail) })).status).toBe(303);
    expect(await isLocked(db(), "2026-03")).toBe(true);
    expect(await count("alerts WHERE kind = 'job_failed' AND ref = 'archive_email' AND resolved_at IS NULL")).toBe(1);
    expect(await (await post("/periods/2026-03/archive-email", {}, { env: envWith(brokenMail) })).text()).toContain("E_SENDER_NOT_VERIFIED");
  });

  it("a resend runs as the archive_email job: a failed one leaves its 紀錄 row and 警示, a sent one ends the 警示; the page's message is unchanged", async () => {
    const { sent, E } = mailer();
    await seed();
    await post("/periods/2026-03/lock", {}, { env: E });
    const all = async <T = unknown>(sql: string) => (await db().prepare(sql).all<T>()).results;
    const openAlerts = async () => (await all<{ message: string; severity: string }>("SELECT message, severity FROM alerts WHERE kind = 'job_failed' AND ref = 'archive_email' AND resolved_at IS NULL")).map((a) => ({ ...a, message: said(a.message) }));
    const runs = () => all<{ status: string; error: string | null }>("SELECT status, error FROM sync_runs WHERE job = 'archive_email' ORDER BY rowid");

    expect(await (await post("/periods/2026-03/archive-email", {}, { env: envWith(brokenMail) })).text()).toBe('<span class="neg">寄信失敗：E_SENDER_NOT_VERIFIED</span>');
    expect(await runs()).toEqual([{ status: "ok", error: null }, { status: "failed", error: "E_SENDER_NOT_VERIFIED" }]);
    expect(await openAlerts()).toEqual([{ message: "關帳封存信執行失敗：E_SENDER_NOT_VERIFIED", severity: "warning" }]);

    expect(await (await post("/periods/2026-03/archive-email", {}, { env: E })).text()).toBe("<span class=\"\">已寄出：Ledger Book：2026-03 已關帳</span>");
    expect(sent).toHaveLength(2);
    expect((await runs()).map((r) => r.status)).toEqual(["ok", "failed", "ok"]);
    expect(await openAlerts()).toEqual([]);
  });

  it("關 12 月時附整年的損益、交易和股東往來，並提醒還沒關的月份", async () => {
    await seed();
    await add("2026-01-15", 2_500_000, "3000", "Wire from owner");
    await add("2026-12-20", -10_000, "6100", "Wyoming Secretary of State");
    await lock("2026-03");
    await lock("2026-12");
    const m = await buildArchiveMail(db(), "2026-12", "https://ledger.example.com");
    expect(m.subject).toBe("Ledger Book：2026-12 已關帳（含 2026 全年資料）");
    expect(m.attachments.map((a) => a.filename)).toEqual(["transactions-2026-12.csv", "pnl-2026-12.csv", "transactions-2026.csv", "pnl-2026.csv", "owner-5472-2026.csv"]);
    expect(m.text).toContain("2026 全年損益");
    expect(m.text).toContain("注意：2026-01、2026-04 還沒關帳");
    expect(m.text).toContain("收入 $5,000.00、費用 $459.00、淨利 $4,541.00");
    expect(m.text).toContain("股東注資 $25,000.00");
    expect(m.attachments[2].content.split("\r\n").filter(Boolean)).toHaveLength(7); // 標題 + 全年 6 筆
    expect(m.attachments[4].content).toContain("Wire from owner");

    await lock("2026-01");
    await lock("2026-04");
    expect((await buildArchiveMail(db(), "2026-12")).text).not.toContain("還沒關帳");
  });

  // The archive files kept in R2. Read as bytes: R2's text() would drop the BOM that Excel needs.
  const stored = async (prefix: string) => {
    const { objects } = await env.BUCKET.list({ prefix });
    const read = async (key: string) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await (await env.BUCKET.get(key))!.arrayBuffer());
    return Object.fromEntries(await Promise.all(objects.map(async (o) => [o.key, await read(o.key)] as const)));
  };
  const asStored = (period: string, files: { filename: string; content: string }[]) => Object.fromEntries(files.map((a) => [`archives/${period}/${a.filename}`, a.content]));
  const brokenBucket = { put: async () => { throw new Error("R2 is unavailable"); } } as unknown as R2Bucket;

  it("when a month is closed, then the archive email's attachments are stored in R2 under archives/YYYY-MM/, byte for byte", async () => {
    const { sent, E } = mailer();
    await seed();
    expect((await post("/periods/2026-03/lock", {}, { env: E })).status).toBe(303);
    const files = await stored("archives/");
    expect(Object.keys(files)).toEqual(["archives/2026-03/pnl-2026-03.csv", "archives/2026-03/transactions-2026-03.csv"]);
    expect(files).toEqual(asStored("2026-03", sent[0].attachments!));
    expect(files["archives/2026-03/transactions-2026-03.csv"]).toMatch(/^﻿id,txn_date/);
    expect((await env.BUCKET.head("archives/2026-03/pnl-2026-03.csv"))?.httpMetadata?.contentType).toBe("text/csv; charset=utf-8");
    expect(await count("sync_runs WHERE job = 'archive_files' AND status = 'ok'")).toBe(1);
  });

  it("when a month is closed with no email set up, then its files are still stored", async () => {
    await seed();
    expect((await post("/periods/2026-03/lock")).status).toBe(303);
    expect(await stored("archives/")).toEqual(asStored("2026-03", (await buildArchiveMail(db(), "2026-03")).attachments));
    expect(await one("SELECT stats_json FROM sync_runs WHERE job = 'archive_email'")).toEqual({ stats_json: expect.stringContaining('"not_configured"') });
  });

  it("when a month is unlocked and closed again, then the latest close overwrites its stored files", async () => {
    await seed();
    await post("/periods/2026-03/lock");
    await post("/periods/2026-03/unlock", { reason: "a refund was missed" });
    await add("2026-03-25", 2_000, "4000", "Refund Co");
    await bankReports("chk", 466_100); // the next sync brings the bank's balance with the refund in it
    expect((await post("/periods/2026-03/lock")).status).toBe(303);
    const files = await stored("archives/2026-03/");
    expect(Object.keys(files)).toHaveLength(2);
    expect(files["archives/2026-03/transactions-2026-03.csv"]).toContain("Refund Co");
    expect(files["archives/2026-03/pnl-2026-03.csv"]).toContain("total,,net,,4671.00");
  });

  it("when December is closed, then the year's files are stored with it; closing another month of that year later refreshes them", async () => {
    await add("2025-03-05", 500_000, "4000", "Stripe");
    await add("2025-06-10", -4_900, "6200", "GitHub, Inc.");
    await add("2025-12-20", -10_000, "6100", "Wyoming Secretary of State");
    await bankReports("chk", 485_100);
    await bankReports("sav", 0);
    await lock("2025-03"); // June stays open

    expect((await post("/periods/2025-12/lock")).status).toBe(303);
    expect(Object.keys(await stored("archives/"))).toEqual([
      "archives/2025-12/owner-5472-2025.csv",
      "archives/2025-12/pnl-2025-12.csv",
      "archives/2025-12/pnl-2025.csv",
      "archives/2025-12/transactions-2025-12.csv",
      "archives/2025-12/transactions-2025.csv",
    ]);

    await add("2025-06-28", -1_500, "6200", "Late June Co");
    await bankReports("chk", 483_600);
    expect((await post("/periods/2025-06/lock")).status).toBe(303);
    const files = await stored("archives/");
    expect(Object.keys(files)).toEqual(expect.arrayContaining(["archives/2025-06/pnl-2025-06.csv", "archives/2025-06/transactions-2025-06.csv"]));
    expect(files["archives/2025-12/transactions-2025.csv"]).toContain("Late June Co");
    expect(await stored("archives/2025-12/")).toEqual(asStored("2025-12", (await buildArchiveMail(db(), "2025-12")).attachments));
  });

  /** The request that closed the month ended a while ago */
  const minutesLater = () => db().prepare("UPDATE alerts SET created_at = ? WHERE kind = 'archive_not_stored'").bind(new Date(Date.now() - 2 * 60_000).toISOString()).run();
  const openArchiveAlerts = async () =>
    (await db().prepare("SELECT kind, ref, severity, message FROM alerts WHERE resolved_at IS NULL ORDER BY ref").all<{ kind: string; ref: string; message: string }>()).results.map((a) => ({ ...a, message: said(a.message) }));

  it("when R2 refuses the write, then the month stays closed, the email still goes and an alert names the month to close again", async () => {
    const { sent, E } = mailer();
    await seed();
    expect((await post("/periods/2026-03/lock", {}, { env: envWith(E, { BUCKET: brokenBucket }) })).status).toBe(303);
    expect(await isLocked(db(), "2026-03")).toBe(true);
    expect(sent).toHaveLength(1);
    expect(await openArchiveAlerts()).toEqual([
      { kind: "archive_not_stored", ref: "2026-03", severity: "warning", message: "2026-03 的關帳封存檔沒有存進 R2（R2 is unavailable）。解除這個月再關一次就會重存。" },
    ]);
    expect(alertTarget({ kind: "archive_not_stored", ref: "2026-03" })).toEqual({ href: "/periods", label: msg("去關帳") });
    expect(await one("SELECT status, json_extract(stats_json, '$.failed') AS failed FROM sync_runs WHERE job = 'archive_files'")).toEqual({ status: "ok", failed: 1 });
  });

  it("when another month is stored after a failed store, then the failed month's alert stays open until that month is stored", async () => {
    await seed();
    await post("/periods/2026-03/lock", {}, { env: envWith({ BUCKET: brokenBucket }) });
    expect((await post("/periods/2026-04/lock")).status).toBe(303);
    expect(Object.keys(await stored("archives/"))).toEqual(["archives/2026-04/pnl-2026-04.csv", "archives/2026-04/transactions-2026-04.csv"]);
    expect((await openArchiveAlerts()).map((a) => [a.kind, a.ref])).toEqual([["archive_not_stored", "2026-03"]]);

    // Reopened, the month owes no files: its 警示 would ask to reopen it
    await post("/periods/2026-03/unlock", { reason: "R2 was down" });
    expect(await count("alerts WHERE kind = 'archive_not_stored' AND resolved_at IS NULL")).toBe(0);
    expect((await post("/periods/2026-03/lock")).status).toBe(303);
    expect(Object.keys(await stored("archives/2026-03/"))).toHaveLength(2);
    expect(await openArchiveAlerts()).toEqual([]);
  });

  it("when the request ends after the month is closed and before its files are stored, then the 警示 is already there; 關帳 sent again finishes it", async () => {
    const { sent, E } = mailer();
    await seed();
    // What the database holds when the first file is about to be written: what a request that dies there leaves behind
    let left: unknown[] = [];
    const dies = { put: async () => { left = await openArchiveAlerts(); throw new Error("the request ended"); } } as unknown as R2Bucket;
    await post("/periods/2026-03/lock", {}, { env: envWith(E, { BUCKET: dies }) });
    expect(left).toEqual([
      { kind: "archive_not_stored", ref: "2026-03", severity: "warning", message: "2026-03 的關帳封存檔沒有存進 R2（關帳時沒有存完）。解除這個月再關一次就會重存。" },
    ]);

    // At first the request that closed the month may still be storing them: 關帳 pressed twice stores and mails once
    await post("/periods/2026-03/lock", {}, { env: E });
    expect([Object.keys(await stored("archives/2026-03/")), sent.length]).toEqual([[], 1]);
    await minutesLater();
    // Pressed twice then, too, one of the two finishes it
    const again = await Promise.all([0, 1].map(async () => post("/periods/2026-03/lock", {}, { env: E })));
    expect(again.map((r) => r.status)).toEqual([303, 303]);
    expect([Object.keys(await stored("archives/2026-03/")).length, sent.length]).toEqual([2, 2]);
    expect(await openArchiveAlerts()).toEqual([]);
    expect(await count("audit_log WHERE action = 'lock'")).toBe(1);
    // Finished: sent once more, it does nothing
    const mails = sent.length;
    await post("/periods/2026-03/lock", {}, { env: E });
    expect(sent).toHaveLength(mails);
    expect(await count("sync_runs WHERE job = 'archive_files'")).toBe(2);
  });

  it("when a month is closed after December, then December's folder is owed too until it is stored", async () => {
    await add("2025-06-10", -4_900, "6200", "GitHub, Inc.");
    await bankReports("chk", -4_900);
    await bankReports("sav", 0);
    await lock("2025-12");
    let left: unknown[] = [];
    const dies = { put: async () => { left = await openArchiveAlerts(); throw new Error("the request ended"); } } as unknown as R2Bucket;
    await post("/periods/2025-06/lock", {}, { env: envWith({ BUCKET: dies }) });
    expect(left).toMatchObject([{ ref: "2025-06" }, { ref: "2025-12" }]);
    await minutesLater();
    await post("/periods/2025-06/lock");
    expect(await openArchiveAlerts()).toEqual([]);
  });

  it("when the year has more 交易 than one export may hold, then its archive holds them all", async () => {
    await db()
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i <= 20000)
         INSERT INTO transactions (id, account_id, source, external_id, txn_date, source_date, amount_cents, payee_raw, payee_norm, category_code, status, review_status, created_at, updated_at, updated_by)
         SELECT 'big' || i, 'chk', 'mercury', 'big' || i, '2025-12-20', '2025-12-20', -1, 'Example', 'EXAMPLE', '6200', 'posted', 'confirmed', 'x', 'x', 'system' FROM n`,
      )
      .run();
    const year = (await buildArchiveMail(db(), "2025-12")).attachments.find((a) => a.filename === "transactions-2025.csv")!;
    expect(year.content.trim().split("\n")).toHaveLength(1 + 20_001);
  });

  it("when the month is not closed, then nothing is stored", async () => {
    await seed();
    await expect(storeArchive(env, "2026-04")).rejects.toThrow("2026-04 還沒關帳");
    expect(await stored("archives/")).toEqual({});
  });
});

describe("設定頁", () => {
  it("可以分別開關通知信、封存信和每週備份信；沒送欄位時不動", async () => {
    const save = (body: Record<string, string>) => post("/settings", body);
    const base = { large_amount: "5000", confidence_threshold: "0.85", ai_trust_min_confirmed: "2" };
    const page = () => html("/settings");
    expect(await page()).toMatch(/name="reminder_email" value="1" checked/);
    expect(await page()).toMatch(/name="backup_email" value="1" checked/);
    expect((await save({ ...base, reminder_email: "0", archive_email: "1", backup_email: "0" })).status).toBe(303);
    const { getSettings } = await import("../src/settings");
    expect(await getSettings(db())).toMatchObject({ reminder_email: false, archive_email: true, backup_email: false });
    expect(await page()).not.toMatch(/name="reminder_email" value="1" checked/);
    expect(await page()).not.toMatch(/name="backup_email" value="1" checked/);
    await save(base); // 舊的呼叫方式沒有這些欄位
    expect(await getSettings(db())).toMatchObject({ reminder_email: false, archive_email: true, backup_email: false });
  });
});
