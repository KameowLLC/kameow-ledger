// Closing a month (關帳) as the owner does it on the 關帳 page: the close itself (lockPeriod, on checkClose's answer),
// then its archive: the files stored in R2, then the archive email, each as a job. Neither undoes the close when it
// fails: a month whose files are not stored has a 警示 that names it, and a failed email is a failed job (both through
// runJob). The page's 寄封存信 sends the email again as the same job.
//
// That 警示 is opened in the batch that closes the month and ended by the files' store, so a request that ends in
// between (the tab closed, a time limit) leaves it behind. 關帳 sent again while it is open finishes what is left, once
// that request must have ended: before, it is the one still storing them (關帳 pressed twice).
import { openAlerts } from "../alerts";
import { archiveOwed, sendArchiveEmail, storeArchive } from "../archive-email";
import type { Env } from "../env";
import { runJob, type JobResult } from "../job-runs";
import { lockPeriod, type CloseCheck } from "./periods";

/** Storing a month's files and sending its mail takes a few seconds; files still owed after this long were left behind. */
const LEFT_BEHIND_MS = 60_000;

export async function closeMonth(env: Env, period: string, today: string): Promise<CloseCheck & { justLocked: boolean }> {
  const leftBehind = async () =>
    (await openAlerts(env.DB, { kinds: ["archive_not_stored"], limit: 1000 })).some((a) => a.ref === period && Date.parse(a.created_at) < Date.now() - LEFT_BEHIND_MS);
  const r = await lockPeriod(env.DB, period, today, await archiveOwed(env.DB, period));
  if (r.justLocked || (r.ok && (await leftBehind()))) {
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
