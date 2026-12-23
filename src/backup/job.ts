// The daily backup as a job: whether this environment backs up, running it, the 警示 it owns (job_failed for
// daily_backup, backup_stale), and the one answer to "what is the backup's state here" that the 總覽 and the status mail
// show. The export itself is src/backup/daily.ts; the weekly mail (ADR 0005) keeps its own gate.
import { conditionEnded, conditionHolds } from "../alerts";
import type { Env } from "../env";
import { lastRun, runJob } from "../job-runs";
import { runDailyBackup, stagingSkipsBackup } from "./daily";

/** With no successful backup for longer than this, backup_stale holds */
const STALE_AFTER_MS = 2 * 86400_000;

/** What the backup's state needs from the environment: the database, and whether it backs up */
export type BackupStateEnv = Pick<Env, "DB" | "ENV_NAME" | "CF_API_TOKEN" | "CF_ACCOUNT_ID" | "D1_DATABASE_ID">;

export interface BackupState {
  /** Staging without its backup settings: what the pages and mails say in place of the last backup. null when this environment backs up. */
  off: string | null;
  /** The last successful backup: when, and its R2 key */
  last: { at: string; key: string | null } | null;
}

/** The backup's state in this environment: the last successful backup, and whether this staging does not back up. */
export async function backupState(env: BackupStateEnv): Promise<BackupState> {
  const skipped = stagingSkipsBackup(env);
  const run = await lastRun(env.DB, "daily_backup", true);
  return {
    off: skipped ? `staging 不備份（沒有設定 ${skipped.join("、")}）` : null,
    last: run?.finished_at ? { at: run.finished_at, key: run.stats?.key ?? null } : null,
  };
}

/**
 * The daily backup job. Staging without its backup settings skips it: no run is recorded and nothing is stale, so the
 * 警示 a failed or missing backup left behind are cleared. Elsewhere it runs as the daily_backup job (a failure raises
 * job_failed), then backup_stale holds while the last success is more than 2 days old, and ends otherwise.
 */
export async function runBackupJob(env: Env, f: typeof fetch = fetch, now = Date.now()): Promise<void> {
  const skipped = stagingSkipsBackup(env);
  if (skipped) {
    console.log(`daily_backup skipped: staging does not back up without ${skipped.join(", ")}`);
    await conditionEnded(env.DB, "job_failed", "daily_backup");
    await conditionEnded(env.DB, "backup_stale", null);
    return;
  }
  await runJob(env.DB, "daily_backup", () => runDailyBackup(env, f));
  const last = (await lastRun(env.DB, "daily_backup", true))?.finished_at;
  if (!last || now - Date.parse(last) > STALE_AFTER_MS) {
    await conditionHolds(env.DB, "backup_stale", null, `超過 2 天沒有成功的備份（上次：${last ?? "從未成功"}）。`);
  } else {
    await conditionEnded(env.DB, "backup_stale", null);
  }
}
