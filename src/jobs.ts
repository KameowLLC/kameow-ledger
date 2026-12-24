// 每日排程和「立刻同步」共用的工作。每一項各自記一筆 sync_runs，其中一項失敗不影響後面。
import { aiPorts, type AiPorts } from "./ai";
import { runBackupJob } from "./backup/job";
import { sendBackupEmail } from "./backup/weekly-email";
import { classifyQueueWithAI } from "./classify/engine";
import { checkDeadlines } from "./deadlines";
import { checkUnclosedPeriods } from "./ledger/periods";
import type { Env } from "./env";
import { pairTransfers, reconcileBalances } from "./ledger/reconcile";
import { sendReminderEmail } from "./reminder-email";
import { bizDate, nowIso } from "./lib/util";
import { purgeConversations } from "./command/conversation";
import { reportInterrupted, runJob } from "./job-runs";
import { syncMercury } from "./sync/mercury";
import { roundJobs, syncRound, type RoundSource } from "./sync/round";
import { stripeNotConfigured, syncStripe } from "./sync/stripe";
import { httpStripes, type StripeConnect } from "./sync/stripe-source";
import { httpMercury, type MercurySource } from "./sync/mercury-source";
import { sendStatusEmail } from "./status-email";
import { pruneWebhookEvents } from "./webhook-delivery";

export interface Deps {
  /** For the backup's calls to Cloudflare's API */
  fetch?: typeof fetch;
  /** The AI; `aiPorts(env)` when not given (tests give `fakeAi`) */
  ai?: AiPorts;
  /**
   * 這一輪最多送幾批給 AI（一批 20 筆，Opus 大約 20 秒）。
   * 網頁上的「立刻同步」只跑 1 批，跑完自動接下一輪：每個請求短，中途離開頁面最多少一批。
   * 每日排程沒有網頁連線，一次多跑幾批。
   */
  aiBatches?: number;
  /** Mercury: its API when not given (tests give an in-memory Mercury) */
  mercury?: MercurySource;
  /** Stripe: its API when not given (tests give Stripe accounts in memory) */
  stripe?: StripeConnect;
}

/**
 * One round of syncing: the sources (src/sync/round.ts: Stripe when STRIPE_ACCOUNTS is set, then Mercury, sharing one
 * write budget), AI 分類, transfer pairing, 餘額核對 (of the accounts this round read up to their balance: reconcileBalances).
 * `round` is what the sources did together; `stripe` and `sync` (Mercury) each source's own result. more = true while an
 * account has 交易 left to read.
 */
export async function runSync(env: Env, deps: Deps = {}) {
  const db = env.DB;
  const began = nowIso();
  const run: { [J in RoundSource["job"]]: Extract<RoundSource, { job: J }>["run"] } = {
    stripe_sync: (budget) => syncStripe(db, env.STRIPE_ACCOUNTS, deps.stripe ?? httpStripes(), { budget }),
    mercury_sync: (budget) => syncMercury(db, deps.mercury ?? httpMercury(env), undefined, budget),
  };
  const jobs = roundJobs(env);
  if (!jobs.includes("stripe_sync")) await stripeNotConfigured(db);
  const round = await syncRound(db, jobs.map((job) => ({ job, run: run[job] }) as RoundSource));
  const ai = await runJob(db, "ai_classify", () => classifyQueueWithAI(db, (deps.ai ?? aiPorts(env)).classifier, deps.aiBatches ?? 1));
  const pair = await runJob(db, "transfer_pairing", () => pairTransfers(db));
  const balances = await runJob(db, "reconcile", () => reconcileBalances(db, undefined, began));
  return { round, stripe: round.runs.stripe_sync ?? null, sync: round.runs.mercury_sync!, ai, pair, balances, more: round.more, ai_remaining: ai.stats?.remaining ?? 0 };
}

export { runJob };

export async function runDaily(env: Env, deps: Deps = {}) {
  // One day for the whole run: the 提醒事項, the unclosed months, and both emails are judged as of it.
  const today = bizDate();
  await reportInterrupted(env.DB);
  await runSync(env, { aiBatches: 10, ...deps });
  await runJob(env.DB, "deadlines", async () => ({ ...(await checkDeadlines(env.DB, today)), unclosed: await checkUnclosedPeriods(env.DB, today) }));
  // 提醒事項通知信：跟在期限檢查後面，寄今天剛進入新階段的事項
  await runJob(env.DB, "reminder_email", () => sendReminderEmail(env, today));
  await runJob(env.DB, "webhook_prune", () => pruneWebhookEvents(env.DB));
  await runJob(env.DB, "command_cleanup", () => purgeConversations(env.DB, env.BUCKET));
  // The backup comes last: the database pauses other requests while it is exported.
  await runBackupJob(env, deps.fetch ?? fetch);
  // Once a week, after a backup of that week exists: mail it to the owner (src/backup/weekly-email.ts).
  await runJob(env.DB, "backup_email", () => sendBackupEmail(env));
  // 狀態信排最後，才能把今天所有工作的結果都寫進去。
  await runJob(env.DB, "status_email", () => sendStatusEmail(env, today));
}
