// The state of the system, read here by both the 總覽 page and the daily status mail, so that they say the same.
export { lastRun, type JobRun };
import { openAlerts, type Alert } from "./alerts";
import { backupState, type BackupState, type BackupStateEnv } from "./backup/job";
import { openDeadlines, type OpenDeadline } from "./deadlines";
import { JOBS, lastRun, type JobRun } from "./job-runs";
import { listOf, msg, say, type Value } from "./i18n";
import { countNeedsReview } from "./ledger/query";
import type { Env } from "./env";
import { bizDate } from "./lib/util";
import { roundJobs, type SourceJob } from "./sync/round";

/** The last run of one source of a sync round */
export type SourceRun = JobRun<SourceJob> & { job: SourceJob };

export interface LedgerStatus {
  /** The open 警示, the most serious first */
  alerts: Alert[];
  /** How many 交易 wait in 待確認 */
  review: number;
  /** The first 提醒事項 to come due, each with how soon that is */
  upcoming: OpenDeadline[];
  /** The last run of each source a round has (src/sync/round.ts), those that ran at least once */
  lastSync: SourceRun[];
  /** The last successful backup, or that this staging does not back up (src/backup/job.ts) */
  backup: BackupState;
}

/** What the status reads of the environment: whether it backs up, and which sources a sync round has */
export type StatusEnv = BackupStateEnv & Pick<Env, "STRIPE_ACCOUNTS">;

/** `today`: what the 提醒事項's days are counted from. The environment, not only its database: the backup's state depends on it. */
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
  if (!runs.length) return say("還沒同步過");
  if (runs.some((r) => r.status === "running")) return say("執行中");
  const failed = runs.filter((r) => r.status === "failed");
  const why = (r: SourceRun): Value => (runs.length > 1 ? msg("{name}：{value}", { name: JOBS[r.job].label, value: r.error ?? "" }) : (r.error ?? ""));
  const result = failed.length ? msg("失敗：{error}", { error: listOf(failed.map(why), "；") }) : msg("成功##括號裡");
  // An interrupted run never finished: it goes by when it started
  const last = runs.map((r) => r.finished_at ?? r.started_at).sort().at(-1)!;
  return say("{name}（{note}）", { name: bizDate(last), note: result });
}
