// One round of reading the sources (ADR 0011 §15: Stripe, when STRIPE_ACCOUNTS is set, then Mercury): which sources a
// round has, the write budget they share, and what the round did, summed over them. The background sync's progress
// and 上次同步 on 總覽 and in the status mail read this result and do not know how many sources there are.
import type { Env } from "../env";
import { listOf, msg, type Message } from "../i18n";
import { JOBS, runJob, type JobResult, type JobStats } from "../job-runs";

/**
 * How many new or changed 交易 one round may write, over all its sources, to stay under D1's limit of queries per
 * invocation: the first source gets it all, the next what is left.
 */
export const MAX_WRITES_PER_RUN = 100;

/** What each source reports of one run (its job's stats: src/sync/stripe.ts, src/sync/mercury.ts) */
export interface SourceStats {
  /** Accounts read this run */
  accounts: number;
  seen: number;
  inserted: number;
  updated: number;
  blocked: number;
  /** Accounts not read to the end: the run's writes ran out, or the reading failed. The next run goes on with them */
  pending_accounts: number;
  /** There is one: another run is needed */
  more: boolean;
}

export type SourceJob = "stripe_sync" | "mercury_sync";

/** One source of a round: its job (in sync_runs) and how it runs with the writes left */
export type RoundSource = { [J in SourceJob]: { job: J; run: (budget: number) => Promise<JobStats[J]> } }[SourceJob];
type AnySource = { job: SourceJob; run: (budget: number) => Promise<JobStats[SourceJob]> };

/** The sources' jobs a round runs for this environment, in order: the one place that decides it. */
export const roundJobs = (env: Pick<Env, "STRIPE_ACCOUNTS">): SourceJob[] => (env.STRIPE_ACCOUNTS?.trim() ? ["stripe_sync", "mercury_sync"] : ["mercury_sync"]);

export interface RoundResult {
  /** Each source's own result, by its job; a source the round does not have is missing */
  runs: { [J in SourceJob]?: JobResult<J> };
  inserted: number;
  updated: number;
  accounts: number;
  pending_accounts: number;
  /** Some source has more to read */
  more: boolean;
  /** Each source that failed, as 「Stripe 同步失敗：…」, joined; null when none did */
  error: Message | null;
}

/**
 * Runs the sources in order, each with what the ones before it left of the budget, and sums what they did, a source that
 * failed in part included (PartialFailure in src/job-runs.ts).
 */
export async function syncRound(db: D1Database, sources: RoundSource[]): Promise<RoundResult> {
  const r: RoundResult = { runs: {}, inserted: 0, updated: 0, accounts: 0, pending_accounts: 0, more: false, error: null };
  const failed: Message[] = [];
  for (const s of sources as AnySource[]) {
    const left = Math.max(0, MAX_WRITES_PER_RUN - r.inserted - r.updated);
    const res = await runJob(db, s.job, () => s.run(left));
    (r.runs as Record<SourceJob, JobResult<SourceJob>>)[s.job] = res;
    if (!res.ok) failed.push(msg("{what}失敗：{error}", { what: JOBS[s.job].label, error: res.error ?? "" }));
    const st = res.stats;
    if (!st) continue;
    r.inserted += st.inserted;
    r.updated += st.updated;
    r.accounts += st.accounts;
    r.pending_accounts += st.pending_accounts;
    r.more ||= st.more;
  }
  r.error = failed.length ? listOf(failed, "；") : null;
  return r;
}
