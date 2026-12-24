// 系統狀態：總覽頁和每日狀態信都從這裡讀，兩邊看到的才會一樣。
export { lastRun, type JobRun };
import { openAlerts, type Alert } from "./alerts";
import { backupState, type BackupState, type BackupStateEnv } from "./backup/job";
import { openDeadlines, type OpenDeadline } from "./deadlines";
import { JOBS, lastRun, type JobRun } from "./job-runs";
import { countNeedsReview } from "./ledger/query";
import type { Env } from "./env";
import { bizDate } from "./lib/util";
import { roundJobs, type SourceJob } from "./sync/round";

/** The last run of one source of a sync round */
export type SourceRun = JobRun<SourceJob> & { job: SourceJob };

export interface LedgerStatus {
  /** 還沒處理的警示，嚴重的在前 */
  alerts: Alert[];
  /** 待確認的交易筆數 */
  review: number;
  /** 最快到期的幾個未完成提醒事項，附上各自有多急 */
  upcoming: OpenDeadline[];
  /** The last run of each source a round has (src/sync/round.ts), those that ran at least once */
  lastSync: SourceRun[];
  /** The last successful backup, or that this staging does not back up (src/backup/job.ts) */
  backup: BackupState;
}

/** What the status reads of the environment: the backup's settings, and which sources a sync round has */
export type StatusEnv = BackupStateEnv & Pick<Env, "STRIPE_ACCOUNTS">;

/** today 用來算提醒事項還有幾天。The environment, not only its database: the backup's state depends on it. */
export async function loadStatus(env: StatusEnv, today: string, opts: { alerts?: number; upcoming?: number } = {}): Promise<LedgerStatus> {
  const db = env.DB;
  const [alerts, review, upcoming, lastSync, backup] = await Promise.all([
    openAlerts(db, { limit: opts.alerts ?? 30 }),
    countNeedsReview(db),
    openDeadlines(db, today, opts.upcoming ?? 3),
    lastSyncs(db, roundJobs(env)),
    backupState(env),
  ]);
  return { alerts, review, upcoming, lastSync, backup };
}

async function lastSyncs(db: D1Database, jobs: SourceJob[]): Promise<SourceRun[]> {
  const runs = await Promise.all(jobs.map(async (job) => {
    const run = await lastRun(db, job);
    return run && { ...run, job };
  }));
  return runs.filter((r) => r !== null);
}

/**
 * 「上次同步」那一句：哪一天、結果如何, over every source of the round: running while one is, failed when one did
 * (each named when the round has more than one source), dated by the last to finish.
 */
export function syncSummary(runs: SourceRun[]): string {
  if (!runs.length) return "還沒同步過";
  if (runs.some((r) => r.status === "running")) return "執行中";
  const failed = runs.filter((r) => r.status === "failed");
  const result = failed.length ? `失敗：${failed.map((r) => (runs.length > 1 ? `${JOBS[r.job].label}：${r.error ?? ""}` : (r.error ?? ""))).join("；")}` : "成功";
  // An interrupted run never finished: it goes by when it started
  const last = runs.map((r) => r.finished_at ?? r.started_at).sort().at(-1)!;
  return `${bizDate(last)}（${result}）`;
}
