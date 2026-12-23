import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openAlerts } from "../src/alerts";
import { JOBS, jobLabel, lastRun, mailSentOn, runJob, statsSummary } from "../src/job-runs";
import { count, db, freshDb } from "./helpers";

beforeEach(freshDb);
afterEach(() => vi.restoreAllMocks());

describe("排程工作的紀錄", () => {
  it("成功：記下結果，解除之前的失敗警示", async () => {
    const r = await runJob(db(), "transfer_pairing", async () => ({ paired: 2, unmatched: 1 }));
    expect(r).toEqual({ ok: true, stats: { paired: 2, unmatched: 1 } });
    const run = await lastRun(db(), "transfer_pairing");
    expect(run).toMatchObject({ status: "ok", error: null, stats: { paired: 2, unmatched: 1 } });
    expect(run?.finished_at).toBeTruthy();
  });

  it("失敗：不丟出去，記成失敗並依工作決定警示的嚴重程度；下次成功就解除", async () => {
    const boom = async () => { throw new Error("HTTP 500"); };
    expect(await runJob(db(), "mercury_sync", boom)).toEqual({ ok: false, error: "HTTP 500" });
    expect(await runJob(db(), "daily_backup", boom)).toMatchObject({ ok: false });
    const alerts = await openAlerts(db());
    expect(alerts.map((a) => [a.ref, a.severity, a.message])).toEqual([
      ["daily_backup", "error", "每日備份執行失敗：HTTP 500"],
      ["mercury_sync", "warning", "Mercury 同步執行失敗：HTTP 500"],
    ]);
    expect(await lastRun(db(), "mercury_sync")).toMatchObject({ status: "failed", error: "HTTP 500", stats: null });
    await runJob(db(), "mercury_sync", async () => ({ accounts: 1, seen: 0, inserted: 0, updated: 0, blocked: 0, voided_missing: 0, more: false, pending_accounts: 0 }));
    expect((await openAlerts(db())).map((a) => a.ref)).toEqual(["daily_backup"]);
    expect((await lastRun(db(), "mercury_sync", true))?.stats?.accounts).toBe(1);
  });

  it("失敗的原因記在紀錄和警示；日誌只記種類和程式的位置，不記對象、金額、日期", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const why = "一筆信用卡消費（Example Vendor，$49.00，2026-03-10）是正數";
    const down = async () => { throw new Error(`讀信用卡時，${why}`, { cause: new RangeError(why) }); };
    expect(await runJob(db(), "mercury_sync", down)).toEqual({ ok: false, error: `讀信用卡時，${why}` });
    expect((await lastRun(db(), "mercury_sync"))!.error).toContain(why);
    expect((await openAlerts(db()))[0].message).toContain(why);
    const log = logged.mock.calls.flat().join("\n");
    expect(log).toMatch(/^job mercury_sync failed: Error\n +at [^]*\ncaused by RangeError\n +at /);
    for (const x of ["Example Vendor", "49.00", "2026-03-10", "信用卡"]) expect(log, x).not.toContain(x);
  });

  it("中斷超過 15 分鐘的同一種工作，下次執行時收尾成失敗", async () => {
    const now = Date.parse("2026-03-10T12:00:00Z");
    await db().prepare("INSERT INTO sync_runs (id, job, started_at, status) VALUES ('old', 'deadlines', '2026-03-10T11:40:00Z', 'running'), ('new', 'deadlines', '2026-03-10T11:55:00Z', 'running')").run();
    await runJob(db(), "deadlines", async () => ({ open: 0, soon: 0, overdue: 0, unclosed: 0 }), now);
    expect(await count("sync_runs WHERE id = 'old' AND status = 'failed'")).toBe(1);
    expect(await count("sync_runs WHERE id = 'new' AND status = 'running'")).toBe(1);
  });

  it("狀態信同一天只算寄過一次：看信件的日期和有沒有真的寄出", async () => {
    expect(await mailSentOn(db(), "status_email", "2026-03-16")).toBe(false);
    await runJob(db(), "status_email", async () => ({ sent: false, reason: "nothing_to_report", date: "2026-03-16" }));
    expect(await mailSentOn(db(), "status_email", "2026-03-16")).toBe(false);
    await runJob(db(), "status_email", async () => ({ sent: true, reason: "sent", date: "2026-03-16", subject: "x" }));
    expect(await mailSentOn(db(), "status_email", "2026-03-16")).toBe(true);
    expect(await mailSentOn(db(), "status_email", "2026-03-17")).toBe(false);
  });

  it("每週備份信一週只算寄過一次：看信件所屬的那一週（週一的日期）", async () => {
    expect(await mailSentOn(db(), "backup_email", "2026-03-16")).toBe(false);
    await runJob(db(), "backup_email", async () => ({ sent: false, reason: "no_backup", week: "2026-03-16" }));
    expect(await mailSentOn(db(), "backup_email", "2026-03-16")).toBe(false);
    await runJob(db(), "backup_email", async () => ({ sent: true, reason: "sent", week: "2026-03-16", backup_date: "2026-03-17", size_bytes: 10, attached: true, subject: "x" }));
    expect(await mailSentOn(db(), "backup_email", "2026-03-16")).toBe(true);
    expect(await mailSentOn(db(), "backup_email", "2026-03-23")).toBe(false);
    // The status mail's day and the backup mail's week are separate records.
    expect(await mailSentOn(db(), "status_email", "2026-03-16")).toBe(false);
  });

  it("名稱和摘要：每個工作都有中文名稱，回報的數字也是", () => {
    for (const j of Object.keys(JOBS)) expect(jobLabel(j)).not.toBe(j);
    expect(jobLabel("old_job")).toBe("old_job");
    expect(statsSummary('{"accounts":2,"seen":10,"inserted":0,"updated":3,"more":true,"pending_accounts":1}')).toBe("帳戶 2・看到 10・新增 0・更新 3・還有下一輪 是・還在匯入的帳戶 1");
    expect(statsSummary('{"open":4,"soon":1,"overdue":0,"unclosed":2}')).toBe("未完成 4・快到期 1・沒關帳的月份 2");
    expect(statsSummary('{"key":"backups/x.sql.gz","size_bytes":1024,"sha256":"ab"}')).toBe("大小（位元組） 1024");
    expect(statsSummary('{"sent":true,"reason":"sent","week":"2026-03-16","backup_date":"2026-03-16","size_bytes":2048,"attached":false}')).toBe("寄出 是・大小（位元組） 2048・附上檔案 否");
    expect(statsSummary("[1,2,3]")).toBe("3 筆");
    expect(statsSummary("{broken")).toBe("");
    expect(statsSummary(null)).toBe("");
  });
});
