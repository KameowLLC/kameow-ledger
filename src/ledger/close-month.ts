// Closing a month (關帳) as the owner does it on the 關帳 page: the close itself (lockPeriod, on checkClose's answer),
// then, only when this call closed the month, its archive: the files stored in R2, then the archive email, each as a
// job. Neither undoes the close when it fails: a month whose files were not stored gets a 警示 that names it, and a
// failed email is a failed job (both through runJob). The page's 寄封存信 sends the email again as the same job.
import { sendArchiveEmail, storeArchive } from "../archive-email";
import type { Env } from "../env";
import { runJob, type JobResult } from "../job-runs";
import { lockPeriod, type CloseCheck } from "./periods";

export async function closeMonth(env: Env, period: string, today: string): Promise<CloseCheck & { justLocked: boolean }> {
  const r = await lockPeriod(env.DB, period, today);
  if (r.justLocked) {
    await runJob(env.DB, "archive_files", () => storeArchive(env, period));
    await runJob(env.DB, "archive_email", () => sendArchiveEmail(env, period));
  }
  return r;
}

/**
 * Sends a closed month's archive email again, whatever the setting says, as the archive_email job the first send runs
 * as: a failure leaves a failed 紀錄 row and the job's 警示, a success ends that 警示.
 */
export const resendArchiveEmail = (env: Env, period: string): Promise<JobResult<"archive_email">> =>
  runJob(env.DB, "archive_email", () => sendArchiveEmail(env, period, true));
