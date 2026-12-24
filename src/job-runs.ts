// 排程工作的紀錄（sync_runs）唯一的讀寫處：有哪些工作、怎麼稱呼、失敗時多嚴重、每個工作回報什麼、怎麼摘要。
// 新增工作時在 JOBS 和 JobStats 各加一項；它回報的數字沒有中文名稱就編譯不過。
import { conditionEnded, conditionHolds, type Severity } from "./alerts";
import type { ArchiveSendStats, ArchiveStoreStats } from "./archive-email";
import type { BackupStats } from "./backup/daily";
import type { BackupSendStats } from "./backup/weekly-email";
import type { BalanceRow } from "./ledger/reconcile";
import { forLog } from "./lib/errors";
import { nowIso, ulid } from "./lib/util";
import type { ReminderSendStats } from "./reminder-email";
import type { SendStats } from "./status-email";
import type { SyncStats } from "./sync/mercury";
import type { StripeSyncStats } from "./sync/stripe";

export const JOBS = {
  stripe_sync: { label: "Stripe 同步", onFail: "warning" },
  mercury_sync: { label: "Mercury 同步", onFail: "warning" },
  ai_classify: { label: "AI 分類", onFail: "warning" },
  transfer_pairing: { label: "轉帳配對", onFail: "warning" },
  reconcile: { label: "餘額核對", onFail: "warning" },
  deadlines: { label: "提醒事項檢查", onFail: "warning" },
  reminder_email: { label: "提醒通知信", onFail: "warning" },
  webhook_prune: { label: "清理 webhook 紀錄", onFail: "warning" },
  // 備份失敗直接是錯誤；其他的先記注意（下次會重試）
  daily_backup: { label: "每日備份", onFail: "error" },
  // The backup itself is safe in R2; a mail that did not go out is tried again on the next day of the week.
  backup_email: { label: "每週備份信", onFail: "warning" },
  status_email: { label: "每日狀態信", onFail: "warning" },
  archive_email: { label: "關帳封存信", onFail: "warning" },
  archive_files: { label: "關帳封存檔", onFail: "warning" },
  command_cleanup: { label: "清理 AI 對話", onFail: "warning" },
} as const satisfies Record<string, { label: string; onFail: Severity }>;

export type Job = keyof typeof JOBS;

/** What each job reports (kept in sync_runs.stats_json). */
export interface JobStats {
  stripe_sync: StripeSyncStats;
  mercury_sync: SyncStats;
  ai_classify: { classified: number; failed: number; remaining: number; given_up: number; error?: string };
  transfer_pairing: { paired: number; unmatched: number };
  reconcile: BalanceRow[];
  deadlines: { open: number; soon: number; overdue: number; unclosed: number };
  reminder_email: ReminderSendStats;
  webhook_prune: { deleted: number };
  daily_backup: BackupStats;
  backup_email: BackupSendStats;
  status_email: SendStats;
  archive_email: ArchiveSendStats;
  archive_files: ArchiveStoreStats;
  command_cleanup: { deleted: number; files: number };
}

type Shown<T> = T extends readonly unknown[] ? never : { [K in keyof T]-?: NonNullable<T[K]> extends number | boolean ? K : never }[keyof T];
/** 紀錄頁會顯示的數字和是非欄位 */
type StatKey = { [J in Job]: Shown<JobStats[J]> }[Job];

const STAT_LABEL: Record<StatKey, string> = {
  accounts: "帳戶", seen: "看到", inserted: "新增", updated: "更新", blocked: "擋下", voided_missing: "作廢", more: "還有下一輪", pending_accounts: "還在匯入的帳戶",
  classified: "分類", failed: "失敗", remaining: "剩下", given_up: "AI 沒有答案", paired: "配對", unmatched: "沒配到",
  open: "未完成", soon: "快到期", overdue: "逾期", unclosed: "沒關帳的月份",
  sent: "寄出", count: "件數", deleted: "刪除", size_bytes: "大小（位元組）", files: "檔案", attached: "附上檔案",
};

/** A run cannot take longer than this: one still marked running after it was interrupted (the request ended, and the Worker with it). */
const STALE_RUN_MS = 15 * 60_000;
const INTERRUPTED = "沒有跑完：執行到一半被中斷（例如網頁在同步時被關掉）";

export interface JobResult<J extends Job> {
  ok: boolean;
  /** What it reported; of a run that failed, only when it failed in part (PartialFailure) */
  stats?: JobStats[J];
  error?: string;
}

/**
 * A job that failed after doing part of its work (one of a source's accounts could not be read, say). What it did is
 * recorded and counted as that of a run that succeeded is, beside the failure.
 */
export class PartialFailure<S> extends Error {
  constructor(message: string, readonly stats: S, options?: ErrorOptions) {
    super(message, options);
  }
}

/**
 * Runs a job and records it in sync_runs. A failure is not thrown: it is recorded, with what a PartialFailure says was
 * done, and raises the job's job_failed 警示, which the next run that succeeds ends.
 */
export async function runJob<J extends Job>(db: D1Database, job: J, fn: () => Promise<JobStats[J]>): Promise<JobResult<J>> {
  const id = ulid();
  await db.prepare("INSERT INTO sync_runs (id, job, started_at, status) VALUES (?, ?, ?, 'running')").bind(id, job, nowIso()).run();
  try {
    const stats = await fn();
    await db.prepare("UPDATE sync_runs SET finished_at = ?, status = 'ok', stats_json = ? WHERE id = ?").bind(nowIso(), JSON.stringify(stats ?? null), id).run();
    await conditionEnded(db, "job_failed", job);
    return { ok: true, stats };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    const did = e instanceof PartialFailure ? { stats: e.stats as JobStats[J] } : {};
    await db.prepare("UPDATE sync_runs SET finished_at = ?, status = 'failed', error = ?, stats_json = ? WHERE id = ?").bind(nowIso(), error.slice(0, 1000), did.stats ? JSON.stringify(did.stats) : null, id).run();
    // The message is in the run and the 警示; the log gets no more than what kind of error it was and where (`forLog`)
    console.error(`job ${job} failed: ${forLog(e)}`);
    await jobFailed(db, job, error);
    return { ok: false, error, ...did };
  }
}

const jobFailed = (db: D1Database, job: Job, error: string) => conditionHolds(db, "job_failed", job, `${JOBS[job].label}執行失敗：${error.slice(0, 300)}`, JOBS[job].onFail);

/** The job_failed 警示 of each job whose last run was interrupted: that run never got to raise it. The daily run starts with this. */
export async function reportInterrupted(db: D1Database, now = Date.now()): Promise<void> {
  const { results } = await db
    .prepare("SELECT job, started_at, status, error FROM sync_runs r WHERE status = 'running' AND NOT EXISTS (SELECT 1 FROM sync_runs n WHERE n.job = r.job AND n.started_at > r.started_at)")
    .all<Pick<JobRun, "started_at" | "status" | "error"> & { job: string }>();
  for (const { job, ...run } of results) if (job in JOBS && seenRun(run, now).status === "failed") await jobFailed(db, job as Job, INTERRUPTED);
}

export interface JobRun<J extends Job = Job> {
  started_at: string;
  finished_at: string | null;
  status: "running" | "ok" | "failed";
  error: string | null;
  /** 工作回報的內容；沒有或格式壞了是 null */
  stats: JobStats[J] | null;
}

function parseStats(json: string | null): unknown {
  try {
    return json ? JSON.parse(json) : null;
  } catch {
    return null; // 壞掉的 stats_json 不該讓頁面打不開
  }
}

/**
 * A run as it is to be read at `now`: one that was interrupted has failed, whatever its row still says. Judged on every
 * read, as src/background-run.ts does for the runs of a Workflow, so nothing has to come back and repair the row.
 */
export const seenRun = <R extends Pick<JobRun, "started_at" | "status" | "error">>(r: R, now = Date.now()): R =>
  r.status === "running" && Date.parse(r.started_at) < now - STALE_RUN_MS ? { ...r, status: "failed", error: INTERRUPTED } : r;

/** 某個工作最近的一次；okOnly 只看成功的。 */
export async function lastRun<J extends Job>(db: D1Database, job: J, okOnly = false): Promise<JobRun<J> | null> {
  const r = await db
    .prepare(`SELECT started_at, finished_at, status, error, stats_json FROM sync_runs WHERE job = ? ${okOnly ? "AND status = 'ok'" : ""} ORDER BY started_at DESC LIMIT 1`)
    .bind(job)
    .first<Omit<JobRun, "stats"> & { stats_json: string | null }>();
  if (!r) return null;
  const { stats_json, ...run } = r;
  const v = parseStats(stats_json);
  return { ...seenRun(run), stats: v && typeof v === "object" ? (v as JobStats[J]) : null };
}

/** The stats field a mail job's "once per …" is keyed on: the status mail's day, the backup mail's week (its Monday). */
const SENT_KEY = { status_email: "$.date", backup_email: "$.week" } as const;

/**
 * Whether a mail job already sent for a day or week. The value is the one the mail reported (`date` or `week`),
 * not when the job ran.
 */
export async function mailSentOn(db: D1Database, job: keyof typeof SENT_KEY, value: string): Promise<boolean> {
  return !!(await db
    .prepare("SELECT 1 FROM sync_runs WHERE job = ? AND status = 'ok' AND json_extract(stats_json, '$.sent') = 1 AND json_extract(stats_json, ?) = ?")
    .bind(job, SENT_KEY[job], value)
    .first());
}

/** 工作的中文名稱。舊紀錄裡的名稱不認得就原樣顯示。 */
export const jobLabel = (job: string) => (job in JOBS ? JOBS[job as Job].label : job);

/** 一次執行回報的內容，濃縮成一行（紀錄頁用）。0 不列（新增除外），最多 6 項。 */
export function statsSummary(json: string | null): string {
  const v = parseStats(json);
  if (Array.isArray(v)) return `${v.length} 筆`;
  if (!v || typeof v !== "object") return "";
  const labels: Record<string, string> = STAT_LABEL;
  return Object.entries(v as Record<string, unknown>)
    .filter((entry): entry is [string, number | boolean] => typeof entry[1] === "number" || typeof entry[1] === "boolean")
    .filter(([k, x]) => !(typeof x === "number" && x === 0 && k !== "inserted"))
    .slice(0, 6)
    .map(([k, x]) => `${labels[k] ?? k} ${x === true ? "是" : x === false ? "否" : x}`)
    .join("・");
}
