import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { conditionHolds, openAlerts } from "../src/alerts";
import { runDailyBackup } from "../src/backup/daily";
import { backupState, runBackupJob } from "../src/backup/job";
import { runJob } from "../src/job-runs";
import { bizDate } from "../src/lib/util";
import { sendStatusEmail } from "../src/status-email";
import { backups, envWith, mailer, staging } from "./env";
import { count, db, freshDb, html, setSetting, urlOf } from "./helpers";

beforeEach(freshDb);

const E = envWith(backups);
const STAGING = envWith(staging);
const noCall = (async () => { throw new Error("must not call Cloudflare's API"); }) as typeof fetch;
const denied = (async () => Response.json({ success: false, errors: [{ message: "denied" }] }, { status: 403 })) as typeof fetch;
const backupAlerts = () => count("alerts WHERE resolved_at IS NULL AND (kind = 'backup_stale' OR (kind = 'job_failed' AND ref = 'daily_backup'))");
const okRun = (finishedAt: string) =>
  db().prepare("INSERT INTO sync_runs (id, job, started_at, finished_at, status, stats_json) VALUES (?, 'daily_backup', ?, ?, 'ok', ?)")
    .bind(`b-${finishedAt}`, finishedAt, finishedAt, JSON.stringify({ key: `backups/daily/${finishedAt.slice(0, 10)}.sql.gz` })).run();

function d1api(sql: string, steps = 2) {
  let polls = 0;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    if (url.includes("/d1/database/dbid/export")) {
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer t");
      polls++;
      const done = polls > steps;
      return Response.json({ success: true, result: { at_bookmark: "bm1", status: done ? "complete" : "active", result: done ? { signed_url: "https://dump.example/x.sql" } : undefined } });
    }
    if (url === "https://dump.example/x.sql") return new Response(sql);
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
}

describe("每日備份：匯出", () => {
  it("匯出、壓縮、寫到 R2，可以解壓還原出原本的內容", async () => {
    const sql = "CREATE TABLE t (id TEXT);\n".repeat(50);
    const stats = await runDailyBackup(E, d1api(sql), "2026-03-20", 1);
    expect(stats.key).toBe("backups/daily/2026-03-20.sql.gz");
    const obj = await env.BUCKET.get(stats.key);
    const text = await new Response(obj!.body!.pipeThrough(new DecompressionStream("gzip"))).text();
    expect(text).toBe(sql);
    expect(obj!.customMetadata!.sha256).toBe(stats.sha256);
  });

  it("匯出檔是空的時視為失敗，不寫入 R2", async () => {
    await expect(runDailyBackup(E, d1api(""), "2026-03-21", 1)).rejects.toThrow(/空的/);
    expect(await env.BUCKET.get("backups/daily/2026-03-21.sql.gz")).toBeNull();
  });
});

describe("the backup job: skip on staging, run, raise or clear its 警示", () => {
  it("a failed backup raises job_failed; with no success in the last 2 days, backup_stale too", async () => {
    await runBackupJob(E, denied);
    expect(await count("alerts WHERE kind = 'job_failed' AND ref = 'daily_backup' AND severity = 'error'")).toBe(1);
    expect((await openAlerts(db())).find((a) => a.kind === "backup_stale")?.message).toBe("超過 2 天沒有成功的備份（上次：從未成功）。");
  });

  it("backup_stale counts 2 days from the last success: a failure the day after one is not stale yet", async () => {
    const now = Date.parse("2026-03-20T19:00:00Z");
    await okRun("2026-03-19T18:05:00Z");
    await runBackupJob(E, denied, now);
    expect(await count("alerts WHERE kind = 'backup_stale' AND resolved_at IS NULL")).toBe(0);
    await runBackupJob(E, denied, now + 2 * 86400_000);
    expect((await openAlerts(db())).find((a) => a.kind === "backup_stale")?.message).toBe("超過 2 天沒有成功的備份（上次：2026-03-19T18:05:00Z）。");
  });

  it("a backup that succeeds clears backup_stale", async () => {
    await conditionHolds(db(), "backup_stale", null, "超過 2 天沒有成功的備份（上次：從未成功）。");
    await runBackupJob(E, d1api("CREATE TABLE t (id TEXT);\n".repeat(50), 0));
    expect(await count("sync_runs WHERE job = 'daily_backup' AND status = 'ok'")).toBe(1);
    expect(await backupAlerts()).toBe(0);
  });

  it("production with a backup setting missing still runs and fails, naming only what is missing", async () => {
    await expect(runDailyBackup(envWith(backups, { D1_DATABASE_ID: "" }), noCall, "2026-03-20", 1)).rejects.toThrow(/^沒有設定 D1_DATABASE_ID$/);
    await expect(runDailyBackup(envWith(backups, { CF_API_TOKEN: undefined, CF_ACCOUNT_ID: "" }), noCall, "2026-03-20", 1)).rejects.toThrow(/^沒有設定 CF_API_TOKEN、CF_ACCOUNT_ID$/);
    // A missing ENV_NAME, or any other name, is production.
    for (const ENV_NAME of [undefined, "production"]) {
      await db().prepare("DELETE FROM alerts").run();
      await runBackupJob(envWith(backups, { ENV_NAME, CF_API_TOKEN: undefined }), noCall);
      const backup = (await openAlerts(db())).filter((a) => a.kind === "job_failed" || a.kind === "backup_stale");
      expect(Object.fromEntries(backup.map((a) => [a.kind, [a.severity, a.message]]))).toEqual({
        backup_stale: ["error", "超過 2 天沒有成功的備份（上次：從未成功）。"],
        job_failed: ["error", "每日備份執行失敗：沒有設定 CF_API_TOKEN"],
      });
      expect(backup).toHaveLength(2);
    }
  });

  it("staging without CF_API_TOKEN: skipped with a log line, no run recorded, and the 警示 a failing backup left are cleared", async () => {
    await runJob(db(), "daily_backup", async () => { throw new Error("沒有設定 CF_API_TOKEN、CF_ACCOUNT_ID 或 D1_DATABASE_ID"); });
    await conditionHolds(db(), "backup_stale", null, "超過 2 天沒有成功的備份（上次：從未成功）。");
    expect(await backupAlerts()).toBe(2);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runBackupJob(STAGING, noCall);
    expect(await count("sync_runs WHERE job = 'daily_backup'")).toBe(1); // the old failure only: a skip records no run
    expect(await backupAlerts()).toBe(0);
    expect(log.mock.calls.map((c) => String(c[0]))).toContainEqual(expect.stringMatching(/daily_backup skipped.*staging.*CF_API_TOKEN/));
    log.mockRestore();
  });

  it("staging with CF_API_TOKEN was asked to back up: with another setting missing it fails and raises what production does", async () => {
    await runBackupJob(envWith(staging, backups, { CF_ACCOUNT_ID: "" }), noCall);
    expect(await backupAlerts()).toBe(2);
    expect((await openAlerts(db())).map((a) => a.message)).toContain("每日備份執行失敗：沒有設定 CF_ACCOUNT_ID");
  });

  it("staging with every setting backs up as usual", async () => {
    await runBackupJob(envWith(staging, backups), d1api("CREATE TABLE t (id TEXT);\n".repeat(50), 0));
    expect(await count("sync_runs WHERE job = 'daily_backup' AND status = 'ok'")).toBe(1);
    expect(await backupAlerts()).toBe(0);
    expect(await env.BUCKET.head(`backups/daily/${bizDate()}.sql.gz`)).not.toBeNull();
    expect(await html("/", { env: envWith(staging, backups) })).toContain(`backups/daily/${bizDate()}.sql.gz`);
  });
});

describe("the backup's state here", () => {
  it("the last successful backup, or that this staging does not back up", async () => {
    expect(await backupState(E)).toEqual({ off: null, last: null });
    await okRun("2026-03-08T18:05:00Z");
    expect(await backupState(E)).toEqual({ off: null, last: { at: "2026-03-08T18:05:00Z", key: "backups/daily/2026-03-08.sql.gz" } });
    expect(await backupState(STAGING)).toEqual({ off: "staging 不備份（沒有設定 CF_API_TOKEN）", last: { at: "2026-03-08T18:05:00Z", key: "backups/daily/2026-03-08.sql.gz" } });
    // The token alone decides, whatever else is missing
    expect((await backupState(envWith({ ENV_NAME: "staging" }))).off).toBe("staging 不備份（沒有設定 CF_API_TOKEN）");
    expect((await backupState(envWith(staging, backups, { CF_ACCOUNT_ID: "" }))).off).toBeNull();
  });

  it("the 總覽 and the status mail say staging does not back up, not an error or no successful backup", async () => {
    const { sent, E: mail } = mailer(staging);
    await setSetting(db(), "email_mode", "daily");
    await sendStatusEmail(mail);
    expect(sent.map((m) => m.subject)).toEqual([`Ledger Book：一切正常（${bizDate()}）`]);
    expect(sent[0].text).toContain("備份：staging 不備份（沒有設定 CF_API_TOKEN）");
    expect(sent[0].text).not.toContain("上次成功備份");
    const page = await html("/", { env: STAGING });
    expect(page).toContain("staging 不備份（沒有設定 CF_API_TOKEN）");
    expect(page).not.toContain("還沒有成功的備份");
  });
});
