import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openAlerts } from "../src/alerts";
import { JOBS, jobLabel, lastRun, mailSentOn, reportInterrupted, runJob, statsSummary } from "../src/job-runs";
import { loadStatus, syncSummary } from "../src/status";
import { count, db, freshDb, html, jobRun } from "./helpers";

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

  describe("a run that never wrote how it ended", () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const running = (id: string, job: string, minutes: number) => jobRun({ id, job, status: "running", started: ago(minutes) });

    it("is still going for 15 minutes; after that it was interrupted, wherever it is read, with nothing written to say so", async () => {
      await running("a", "deadlines", 5);
      expect(await lastRun(db(), "deadlines")).toMatchObject({ status: "running", error: null });
      await running("b", "mercury_sync", 20);
      expect(await lastRun(db(), "mercury_sync")).toMatchObject({ status: "failed", error: expect.stringContaining("中斷") });
      expect(syncSummary((await loadStatus(env, "2026-03-17")).lastSync)).toMatch(/^\d{4}-\d\d-\d\d（失敗：沒有跑完：執行到一半被中斷/);
      const rows = (await html("/activity?tab=jobs")).split("<tr>").slice(2);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatch(/提醒事項檢查.*執行中/s);
      expect(rows[1]).toMatch(/Mercury 同步.*中斷.*失敗/s);
      expect(rows[1]).not.toContain("執行中");
      expect(await count("sync_runs WHERE status = 'running'")).toBe(2);
    });

    it("raises its job's 警示 at the next daily run, unless the job has run again since; the next run that succeeds ends it", async () => {
      await running("mail", "archive_email", 60 * 20);
      await running("sync", "mercury_sync", 60 * 20);
      await jobRun({ id: "sync2", job: "mercury_sync", status: "ok", started: ago(60), finished: ago(59) });
      await running("pair", "transfer_pairing", 5);
      await running("gone", "a_retired_job", 60 * 20);
      await reportInterrupted(db());
      expect((await openAlerts(db())).map((a) => [a.ref, a.severity, a.message])).toEqual([
        ["archive_email", "warning", expect.stringMatching(/^關帳封存信執行失敗：沒有跑完/)],
      ]);
      await runJob(db(), "archive_email", async () => ({ sent: false, reason: "off", period: "2026-02" }));
      expect(await openAlerts(db())).toEqual([]);
    });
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
    expect(statsSummary("[1,2,3]")).toBe("3 個帳戶"); // 餘額核對's: one for each account
    expect(statsSummary("{broken")).toBe("");
    expect(statsSummary(null)).toBe("");
  });
});
