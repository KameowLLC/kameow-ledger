// The jobs of the daily schedule and of 立刻同步. Each is a row of its own in sync_runs, and one that fails does not stop
// those after it.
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
import { inOwnersLang } from "./settings";
import { pruneWebhookEvents } from "./webhook-delivery";

export interface Deps {
  /** For the backup's calls to Cloudflare's API */
  fetch?: typeof fetch;
  /** The AI; `aiPorts(env)` when not given (tests give `fakeAi`) */
  ai?: AiPorts;
  /**
   * The most batches this round sends the AI (20 交易 each, about 20 seconds with Opus). A round of 立刻同步 sends one,
   * so that its progress is seen often; the daily schedule, which nobody watches, sends more at once.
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

export const runDaily = (env: Env, deps: Deps = {}) => inOwnersLang(env.DB, () => daily(env, deps));

async function daily(env: Env, deps: Deps) {
  // One day for the whole run: the 提醒事項, the unclosed months, and both emails are judged as of it.
  const today = bizDate();
  await reportInterrupted(env.DB);
  await runSync(env, { aiBatches: 10, ...deps });
  await runJob(env.DB, "deadlines", async () => ({ ...(await checkDeadlines(env.DB, today)), unclosed: await checkUnclosedPeriods(env.DB, today) }));
  // After the 提醒事項 were checked: it has those due a notice today
  await runJob(env.DB, "reminder_email", () => sendReminderEmail(env, today));
  await runJob(env.DB, "webhook_prune", () => pruneWebhookEvents(env.DB));
  await runJob(env.DB, "command_cleanup", () => purgeConversations(env.DB, env.BUCKET));
  // The backup comes last: the database pauses other requests while it is exported.
  await runBackupJob(env, deps.fetch ?? fetch);
  // Once a week, after a backup of that week exists: mail it to the owner (src/backup/weekly-email.ts).
  await runJob(env.DB, "backup_email", () => sendBackupEmail(env));
  // Last, so that it has what came of all the others.
  await runJob(env.DB, "status_email", () => sendStatusEmail(env, today));
}
