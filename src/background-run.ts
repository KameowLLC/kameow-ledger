// The liveness rule of a run that a Cloudflare Workflow carries out in the background: 立刻同步 (sync_requests) and the
// answer to an AI 指令 message (command_turns). Each table keeps its own columns; the rule uses four of them:
//
//   status    running, done or failed
//   attempt   the Workflow instance (its id) working on the row; a retry gives the row a new one
//   alive_at  when that attempt last reported progress, or started
//   error     why the run failed
//
// A run is live while it is running and its attempt has reported within the run's quiet limit. Past the limit it has
// failed, whatever the row still says: nothing has to write to repair it, and a page that shows it only reads. An
// attempt's progress and result land only while it holds a live row, so once the run has finished, failed, gone quiet
// or been retried, a late write from the old attempt misses. Its failure is the one exception: it lands while the
// attempt still holds the row, even quiet, so a step that ran out of time after the quiet limit is recorded with its
// reason (it cannot bring a run back, only end it). The time is passed in.
// Jobs (sync_runs) have a simpler rule of the same kind, on when they started: seenRun in job-runs.ts.
import type { WorkflowStep } from "cloudflare:workers";
import { cut, said, say, stored, type Label, type Value } from "./i18n";
import { saidBy } from "./lib/errors";
import { ulid } from "./lib/util";

export type RunStatus = "running" | "done" | "failed";

/** The rule's columns, which every run table has besides its own. */
export interface RunColumns {
  status: RunStatus;
  attempt: string | null;
  alive_at: string | null;
  error: string | null;
}

/** One attempt at a run: the row, and the Workflow instance working on it. */
export interface Attempt {
  id: string;
  attempt: string;
}

/** Columns of the table's own: SQL written in the code, with its values in `binds`. */
export interface Columns {
  set: string;
  binds?: unknown[];
}

/** The condition for a write to another table that belongs to an attempt: `sql` goes in its WHERE, `binds` after its own. */
export interface Owned {
  sql: string;
  binds: unknown[];
}

/** How both Workflows run a step: once, because a retry would call Mercury or the AI again; for at most 15 minutes. */
export const STEP = { retries: { limit: 0, delay: 0 }, timeout: "15 minutes" } as const;

const iso = (ms: number) => new Date(ms).toISOString();
const also = (c?: Columns) => (c ? `, ${c.set}` : "");
/** The attempt holds the row: still running, under this attempt. `p` qualifies the columns. */
const HOLDS = (p = "") => `${p}id = ? AND ${p}attempt = ? AND ${p}status = 'running'`;
/** ...and has not gone quiet. */
const HELD = (p = "") => `${HOLDS(p)} AND ${p}alive_at > ?`;

/**
 * The rule over one table. `quietMs` is how long a working attempt can go without reporting: longer than the longest
 * stretch between two of its reports. `quietError` is what the owner reads on a run that went quiet. `onEnd` gives the
 * table's own columns that every result sets, whichever way the run ends.
 */
export function backgroundRun(
  table: "sync_requests" | "command_turns",
  rule: { quietMs: number; quietError: Label; onEnd: (now: number) => Columns },
) {
  const cutoff = (now: number) => iso(now - rule.quietMs);
  const live = (r: RunColumns, now: number) => r.status === "running" && (r.alive_at ?? "") > cutoff(now);
  const held = (run: Attempt, now: number) => [run.id, run.attempt, cutoff(now)];

  async function finish(
    db: D1Database,
    run: Attempt,
    now: number,
    end: { status: "done" | "failed"; error?: Value | null; columns?: Columns },
    alongside: (owned: Owned) => D1PreparedStatement[] = () => [],
  ): Promise<boolean> {
    // A failure needs only the attempt to hold the row; a result also needs it not to have gone quiet.
    const [cond, binds] = end.status === "failed" ? [HOLDS, [run.id, run.attempt]] : [HELD, held(run, now)];
    const owned = { sql: `EXISTS (SELECT 1 FROM ${table} AS run WHERE ${cond("run.")})`, binds };
    const ended = rule.onEnd(now);
    const result = db
      .prepare(`UPDATE ${table} SET status = ?, error = COALESCE(?, error)${also(ended)}${also(end.columns)} WHERE ${cond()}`)
      .bind(end.status, end.error ? stored(cut(end.error, 500)) : null, ...(ended.binds ?? []), ...(end.columns?.binds ?? []), ...binds);
    // The other writes go first: the result takes the row out of running, after which their condition would fail.
    const out = await db.batch([...alongside(owned), result]);
    return out[out.length - 1].meta.changes > 0;
  }

  return {
    /** Still going at `now`: running, and its attempt has reported within the quiet limit. */
    live: (r: RunColumns | null, now: number): boolean => !!r && live(r, now),

    /** The run as the owner sees it at `now`: a running row whose attempt went quiet has failed. Its error is in the language of now. */
    seen: <R extends RunColumns>(r: R, now: number): R =>
      r.status === "running" && !live(r, now) ? { ...r, status: "failed", error: say(rule.quietError) } : { ...r, error: r.error && said(r.error) },

    /** The rule's columns for a new row: running, under a new attempt, alive from `now`. */
    fresh: (now: number) => ({ status: "running" as const, attempt: ulid(now), alive_at: iso(now) }),

    /**
     * A new attempt on a run that ended without a result (failed, or quiet too long), from `now`; `reset` clears the
     * table's own columns. Null when the run is still going or done. From here on the old attempt's writes miss.
     */
    async retry(db: D1Database, id: string, now: number, reset?: Columns): Promise<Attempt | null> {
      const attempt = ulid(now);
      const r = await db
        .prepare(`UPDATE ${table} SET status = 'running', attempt = ?, alive_at = ?, error = NULL${also(reset)} WHERE id = ? AND (status = 'failed' OR (status = 'running' AND COALESCE(alive_at, '') <= ?))`)
        .bind(attempt, iso(now), ...(reset?.binds ?? []), id, cutoff(now))
        .run();
      return r.meta.changes ? { id, attempt } : null;
    },

    /** The attempt reports progress at `now`, with its own columns if any. False when the row is no longer its own. */
    async report(db: D1Database, run: Attempt, now: number, columns?: Columns): Promise<boolean> {
      const r = await db.prepare(`UPDATE ${table} SET alive_at = ?${also(columns)} WHERE ${HELD()}`).bind(iso(now), ...(columns?.binds ?? []), ...held(run, now)).run();
      return r.meta.changes > 0;
    },

    /**
     * The attempt's result at `now`: done, or failed with the reason, with the table's own columns if any. Done lands
     * only on a live row; failed also on one that went quiet, as long as it is still this attempt's and running.
     * `alongside` gives the writes to other tables that belong with it (an answer's 提案), each with `owned` in its
     * condition: they land in the same batch, and only if the result does. False when the row is no longer the
     * attempt's, and nothing was written.
     */
    finish,

    /**
     * How both Workflows end: `body` runs the attempt's steps, and whatever it throws (a step that failed or ran out of
     * time) is recorded as the attempt's failure, in a step of its own. `clock` is the Workflow's.
     */
    async carryOut(db: D1Database, step: WorkflowStep, run: Attempt, body: () => Promise<unknown>, clock: () => number = Date.now): Promise<void> {
      try {
        await body();
      } catch (e) {
        const error = saidBy(e);
        await step.do("mark failed", STEP, () => finish(db, run, clock(), { status: "failed", error }));
      }
    },
  };
}
