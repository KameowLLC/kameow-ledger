import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ALERT_KINDS, alertTarget, conditionChecked, conditionEnded, conditionHolds, conditionHoldsOnlyFor, eventHappened, openAlerts, resolveAlertById, triage, RECON_ALERTS, type AlertKind,
} from "../src/alerts";
import { addCustomDeadline, completeDeadline } from "../src/deadlines";
import { upsertSourceTxn } from "../src/ledger/write";
import { auditHistory } from "../src/lib/audit";
import { lastRun, loadStatus, syncSummary } from "../src/status";
import { envWith, staging } from "./env";
import { count, db, freshDb, jobRun, src } from "./helpers";

beforeEach(freshDb);

const run = (id: string, job: string, status: "running" | "ok" | "failed", started: string, finished: string | null, stats: string | null = null, error: string | null = null) =>
  jobRun({ id, job, status, started, finished, stats: stats ?? undefined, error });

describe("警示", () => {
  it("列出還沒處理的：錯誤在前；可以只看某幾種；同一件事不重複記，內容換成最新的", async () => {
    await conditionHolds(db(), "setup_formation_date", null, "去設定");
    await conditionHolds(db(), "transfer_unmatched", "t1", "轉帳沒配到");
    await conditionHolds(db(), "balance_mismatch", "chk", "差 $1");
    await conditionHolds(db(), "balance_mismatch", "chk", "差 $2"); // 同一件事：換成最新的內容
    expect((await openAlerts(db())).map((a) => [a.kind, a.severity, a.message])).toEqual([
      ["balance_mismatch", "error", "差 $2"],
      ["transfer_unmatched", "warning", "轉帳沒配到"],
      ["setup_formation_date", "info", "去設定"],
    ]);
    expect((await openAlerts(db(), { kinds: RECON_ALERTS })).map((a) => a.kind)).toEqual(["balance_mismatch", "transfer_unmatched"]);
    expect(await openAlerts(db(), { limit: 1 })).toHaveLength(1);
  });

  it("情況類：不成立時系統自己解除，只解除那一個對象的；之後又成立就再記一筆", async () => {
    await conditionHolds(db(), "balance_mismatch", "chk", "差 $1");
    await conditionHolds(db(), "balance_mismatch", "sav", "差 $2");
    await conditionEnded(db(), "balance_mismatch", "chk");
    await conditionEnded(db(), "balance_mismatch", "chk"); // 已經解除：什麼都不做
    expect((await openAlerts(db())).map((a) => a.ref)).toEqual(["sav"]);
    await conditionHolds(db(), "balance_mismatch", "chk", "差 $3");
    expect((await openAlerts(db())).map((a) => String(a.ref)).sort()).toEqual(["chk", "sav"]);
    expect(await count("alerts WHERE kind = 'balance_mismatch' AND ref = 'chk'")).toBe(2);
  });

  it("只對這些對象成立：同一種的其他對象解除，成立的記上或換成最新的內容", async () => {
    await conditionHoldsOnlyFor(db(), "period_unclosed", new Map([["2026-01", "1 月沒關"], ["2026-02", "2 月沒關"]]));
    const feb = (await openAlerts(db())).find((a) => a.ref === "2026-02")!;
    await conditionHoldsOnlyFor(db(), "period_unclosed", new Map([["2026-02", "2 月還沒關"], ["2026-03", "3 月沒關"]]));
    const open = await openAlerts(db());
    expect(open.map((a) => `${a.ref} ${a.message}`).sort()).toEqual(["2026-02 2 月還沒關", "2026-03 3 月沒關"]);
    expect(open.find((a) => a.ref === "2026-02")).toMatchObject({ id: feb.id, created_at: feb.created_at });
    await conditionHoldsOnlyFor(db(), "period_unclosed", new Map());
    expect(await openAlerts(db())).toEqual([]);
  });

  it("只檢查了這些對象：對不上的記上、對得上的解除，沒檢查到的不動", async () => {
    await conditionChecked(db(), "treasury_amount_check", new Map([["treasury:a", "a 對不上"], ["treasury:b", "b 對不上"]]));
    await conditionChecked(db(), "treasury_amount_check", new Map([["treasury:a", null], ["treasury:c", "c 對不上"]]));
    expect((await openAlerts(db())).map((a) => `${a.ref} ${a.message}`).sort()).toEqual(["treasury:b b 對不上", "treasury:c c 對不上"]);
    await conditionChecked(db(), "treasury_amount_check", new Map());
    expect(await openAlerts(db())).toHaveLength(2);
  });

  it("事件類：同一件事還沒處理時不重複記，各個對象各一筆；系統不會自己解除", async () => {
    await eventHappened(db(), "late_arrival", "t1", "晚到");
    await eventHappened(db(), "late_arrival", "t1", "晚到（更新）");
    await eventHappened(db(), "late_arrival", "t2", "另一筆晚到");
    expect((await openAlerts(db())).map((a) => `${a.ref} ${a.message}`).sort()).toEqual(["t1 晚到（更新）", "t2 另一筆晚到"]);
  });

  it("按「已處理」：解除並留一筆操作紀錄；重按或 ID 不存在不會多記", async () => {
    await conditionHolds(db(), "ai_failed", null, "AI 分類失敗");
    const [a] = await openAlerts(db());
    expect(await resolveAlertById(db(), a.id)).toBe(true);
    expect(await openAlerts(db())).toEqual([]);
    expect(await resolveAlertById(db(), a.id)).toBe(false);
    expect(await resolveAlertById(db(), "nope")).toBe(false);
    const log = await auditHistory(db(), "alert", a.id);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actor: "user", action: "resolve" });
    expect(log[0].before_json).toContain("AI 分類失敗");
  });

  it("每種警示連到處理它的那一頁（新增種類時這張表也要加，否則編譯不過）", () => {
    const links: Record<AlertKind, string | null> = {
      deadline: "/deadlines",
      deadline_urgent: "/deadlines",
      deadline_overdue: "/deadlines",
      period_unclosed: "/periods",
      archive_not_stored: "/periods",
      setup_formation_date: "/settings",
      account_gone: "/accounts",
      balance_mismatch: "/reconciliation",
      treasury_amount_check: "/reconciliation",
      stripe_currency: "/reconciliation",
      transfer_unmatched: "/transactions/s1",
      late_arrival: "/transactions/s1",
      locked_change: "/transactions/s1",
      amount_changed: "/transactions/s1",
      stripe_sales_tax: "/transactions/s1",
      stripe_deposit_adjust: "/transactions/s1",
      // ref 是工作名稱、還沒寫進帳上的 Mercury 交易，或沒有對象
      job_failed: null,
      bad_source_date: null,
      backup_stale: null,
      ai_failed: null,
      stripe_config: null,
    };
    for (const [kind, href] of Object.entries(links)) expect(alertTarget({ kind, ref: "s1" })?.href ?? null, kind).toBe(href);
    expect(Object.keys(links).sort()).toEqual(Object.keys(ALERT_KINDS).sort());
    expect(alertTarget({ kind: "late_arrival", ref: null })).toBeNull();
    expect(alertTarget({ kind: "retired_kind", ref: "s1" })).toBeNull(); // 舊資料裡已經不用的種類
  });

  it("事件只有這幾種，其他都是系統會自己解除的情況", () => {
    const events = Object.entries(ALERT_KINDS).filter(([, k]) => k.lifecycle === "event").map(([kind]) => kind);
    expect(events.sort()).toEqual(["account_gone", "amount_changed", "bad_source_date", "late_arrival", "locked_change", "stripe_deposit_adjust", "stripe_sales_tax"]);
  });

  it("種類決定有沒有對象、是情況還是事件、嚴重度由誰給：寫錯編譯不過", () => {
    // Never called: these lines are checked by the compiler (npm run typecheck), not run.
    const wrong = (d: D1Database) => [
      // @ts-expect-error ai_failed is about the whole system: it takes no ref
      conditionHolds(d, "ai_failed", "x", "m"),
      // @ts-expect-error balance_mismatch names an account
      conditionHolds(d, "balance_mismatch", null, "m"),
      // @ts-expect-error bad_source_date names the transaction at Mercury
      eventHappened(d, "bad_source_date", null, "m"),
      // @ts-expect-error an event is not cleared by the system
      conditionEnded(d, "late_arrival", "t1"),
      // @ts-expect-error a condition is not an event
      eventHappened(d, "ai_failed", null, "m"),
      // @ts-expect-error job_failed takes the job's own severity
      conditionHolds(d, "job_failed", "daily_backup", "m"),
      // @ts-expect-error the catalogue fixes this kind's severity
      conditionHolds(d, "balance_mismatch", "chk", "m", "info"),
      // @ts-expect-error a kind about the whole system has no subjects to list
      conditionHoldsOnlyFor(d, "ai_failed", new Map()),
    ];
    expect(wrong).toBeTypeOf("function");
  });

  it("哪些算要處理：info 不算；提醒事項有自己的信時也不算", () => {
    const info = { kind: "setup_formation_date", severity: "info" } as const;
    const due = { kind: "deadline", severity: "warning" } as const;
    const bad = { kind: "balance_mismatch", severity: "error" } as const;
    expect(triage([info])).toEqual({ urgent: 0, attention: false });
    expect(triage([info, due])).toEqual({ urgent: 1, attention: true });
    expect(triage([info, due], true)).toEqual({ urgent: 1, attention: false });
    expect(triage([due, bad], true)).toEqual({ urgent: 2, attention: true });
  });
});

describe("系統狀態", () => {
  it("什麼都還沒發生", async () => {
    expect(await loadStatus(env, "2026-03-17")).toEqual({ alerts: [], review: 0, upcoming: [], lastSync: [], backup: { off: null, last: null } });
    // Staging without CF_API_TOKEN says so in place of the last backup (test/backup.test.ts has the rest).
    expect((await loadStatus(envWith(staging), "2026-03-17")).backup.off).toBe("staging 不備份（沒有設定 CF_API_TOKEN）");
    expect(syncSummary([])).toBe("還沒同步過");
  });

  it("一次讀出警示、待確認筆數、近期提醒、上次同步和上次成功的備份", async () => {
    await conditionHolds(db(), "ai_failed", null, "AI 分類失敗");
    await upsertSourceTxn(db(), src());
    await upsertSourceTxn(db(), src({ status: "pending" }));
    for (const [title, due, done] of [["d1", "2026-05-01", false], ["d2", "2026-04-01", false], ["d3", "2026-03-01", true], ["d4", "2026-06-01", false]] as const) {
      const id = await addCustomDeadline(db(), { title, due_date: due, note: null, repeat_months: 0 }, "2026-03-17");
      if (done) await completeDeadline(db(), id, "2026-03-17");
    }
    await run("r1", "mercury_sync", "ok", "2026-03-09T12:00:00Z", "2026-03-09T12:01:00Z");
    await run("r2", "mercury_sync", "failed", "2026-03-10T12:00:00Z", "2026-03-10T18:00:00Z", null, "HTTP 500");
    await run("b1", "daily_backup", "ok", "2026-03-08T12:00:00Z", "2026-03-08T18:05:00Z", '{"key":"backups/daily/2026-03-08.sql.gz"}');
    await run("b2", "daily_backup", "failed", "2026-03-09T12:00:00Z", "2026-03-09T12:05:00Z", null, "boom");

    const alerts = await count("alerts");
    const s = await loadStatus(env, "2026-03-17", { upcoming: 2 });
    // d2 is due within the reminder period; no formation date is set
    expect(s.alerts.map((a) => a.kind).sort()).toEqual(["ai_failed", "deadline", "setup_formation_date"]);
    expect(s.review).toBe(1);
    expect(s.upcoming.map((d) => d.title)).toEqual(["d2", "d1"]);
    expect(s.lastSync).toMatchObject([{ job: "mercury_sync", status: "failed", error: "HTTP 500" }]);
    expect(s.backup.last).toEqual({ at: "2026-03-08T18:05:00Z", key: "backups/daily/2026-03-08.sql.gz" });
    expect(syncSummary(s.lastSync)).toBe("2026-03-10（失敗：HTTP 500）");
    expect(await count("alerts")).toBe(alerts); // reading writes nothing
  });

  it("上次同步的文字；壞掉的 stats_json 不會讓讀取失敗", async () => {
    await run("r1", "mercury_sync", "ok", "2026-03-09T12:00:00Z", "2026-03-09T18:00:00Z", "{not json");
    const ok = await lastRun(db(), "mercury_sync");
    expect(ok?.stats).toBeNull();
    expect(syncSummary((await loadStatus(env, "2026-03-17")).lastSync)).toBe("2026-03-09（成功）");
    await run("r2", "mercury_sync", "running", new Date().toISOString(), null);
    expect(syncSummary((await loadStatus(env, "2026-03-17")).lastSync)).toBe("執行中");
    expect((await lastRun(db(), "mercury_sync", true))?.started_at).toBe("2026-03-09T12:00:00Z");
    expect(syncSummary([{ job: "mercury_sync", started_at: "", finished_at: "2026-03-10T18:00:00Z", status: "failed", error: null, stats: null }])).toBe("2026-03-10（失敗：）");
    await run("b1", "daily_backup", "ok", "2026-03-08T12:00:00Z", "2026-03-08T18:05:00Z", "null");
    expect((await loadStatus(env, "2026-03-17")).backup.last).toEqual({ at: "2026-03-08T18:05:00Z", key: null });
  });
});
