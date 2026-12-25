// 立刻同步 runs in the background: the button only creates a Cloudflare Workflow, which runs round after round until
// the work is done, whether or not the page stays open. Each round adds its figures to sync_requests, which the page
// reads to show progress. Whether a run is still going, and which writes count, is the rule in background-run.ts.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { backgroundRun, STEP, type Attempt, type RunColumns } from "./background-run";
import { AI_MAX_ATTEMPTS } from "./classify/engine";
import type { Env } from "./env";
import { dots, kept, msg, said, say, sentences, stored, type Value } from "./i18n";
import { runSync, type Deps } from "./jobs";
import { recordAudit, type Actor } from "./lib/audit";
import { saidBy } from "./lib/errors";
import { ulid } from "./lib/util";
import { inOwnersLang } from "./settings";

/** At most this many rounds. A few are usually enough; past this the daily schedule carries on. */
export const MAX_ROUNDS = 40;
/**
 * A run that has not reported for this long has stopped, and 立刻同步 can start again. A round reports when it ends
 * and may take up to 15 minutes (the step timeout), so a working run always reports well within this.
 */
export const STALE_REQUEST_MS = 30 * 60_000;

const SYNC_RUN = backgroundRun("sync_requests", {
  quietMs: STALE_REQUEST_MS,
  quietError: "沒有跑完：背景同步超過 30 分鐘沒有回報",
  onEnd: (now) => ({ set: "finished_at = ?", binds: [new Date(now).toISOString()] }),
});

export interface SyncRequest extends RunColumns {
  id: string;
  started_at: string;
  finished_at: string | null;
  round: number;
  inserted: number;
  updated: number;
  classified: number;
  paired: number;
  accounts: number;
  pending_accounts: number;
  ai_remaining: number;
  sync_error: string | null;
  ai_error: string | null;
}

export const latestSyncRequest = (db: D1Database) => db.prepare("SELECT * FROM sync_requests ORDER BY started_at DESC, id DESC LIMIT 1").first<SyncRequest>();

export const getSyncRequest = (db: D1Database, id: string) => db.prepare("SELECT * FROM sync_requests WHERE id = ?").bind(id).first<SyncRequest>();

/** Starts a background sync at `now`, or keeps the one still going. Records the audit entry only when one starts. */
export async function startSync(env: Env, actor: Actor = "user", now = Date.now()): Promise<{ req: SyncRequest; started: boolean }> {
  const cur = await latestSyncRequest(env.DB);
  if (cur && SYNC_RUN.live(cur, now)) return { req: cur, started: false };
  const id = ulid(now);
  const { status, attempt, alive_at } = SYNC_RUN.fresh(now);
  await env.DB.prepare("INSERT INTO sync_requests (id, started_at, status, attempt, alive_at) VALUES (?, ?, ?, ?, ?)").bind(id, alive_at, status, attempt, alive_at).run();
  await recordAudit(env.DB, { actor, action: "sync", entity: "system", id: "manual" });
  try {
    // The Workflow instance id is the attempt.
    await env.SYNC.create({ id: attempt, params: { id } });
  } catch (e) {
    await finish(env.DB, { id, attempt }, now, "failed", msg("沒辦法開始背景同步：{error}", { error: saidBy(e) }));
  }
  return { req: (await getSyncRequest(env.DB, id))!, started: true };
}

/** The run a page shows when it opens: the latest, while it is still going at `now`. */
export async function activeSync(db: D1Database, now: number): Promise<SyncProgress | null> {
  const r = await latestSyncRequest(db);
  return r && SYNC_RUN.live(r, now) ? syncProgress(r, now) : null;
}

const finish = (db: D1Database, run: Attempt, now: number, status: "done" | "failed", error: Value | null = null) => SYNC_RUN.finish(db, run, now, { status, error });

/**
 * Runs one round and adds its figures to the row. Returns whether to run another: not once the work is done, and not
 * when the row is no longer this attempt's (it failed, went quiet or was replaced), whose figures are then dropped.
 */
export async function runSyncRound(env: Env, run: Attempt, deps: Deps = {}, clock: () => number = Date.now): Promise<boolean> {
  const r = await inOwnersLang(env.DB, () => runSync(env, deps));
  // What every source did together (src/sync/round.ts): the progress shows the accounts, 交易 and failures of all
  const s = r.round;
  const classified = r.ai.stats?.classified ?? 0;
  // The AI that did not answer, or a job that failed around it
  const aiError = r.ai.ok ? (r.ai.stats?.error ?? null) : (r.ai.error ?? msg("失敗"));
  const progressed = s.inserted + s.updated > 0 || classified > 0;
  // Another round when this one got somewhere and something is left (history still importing, or 交易 to classify)
  const again = progressed && (r.more || (!aiError && r.ai_remaining > 0));
  const counted = await SYNC_RUN.report(env.DB, run, clock(), {
    set: `round = round + 1, inserted = inserted + ?, updated = updated + ?, classified = classified + ?, paired = paired + ?,
          accounts = ?, pending_accounts = ?, ai_remaining = ?, sync_error = ?, ai_error = ?`,
    binds: [s.inserted, s.updated, classified, r.pair.stats?.paired ?? 0, s.accounts, s.pending_accounts, r.ai_remaining, s.error && stored(s.error), aiError && stored(aiError)],
  });
  if (!counted) return false;
  const n = r.ai.stats?.given_up;
  if (!again) await finish(env.DB, run, clock(), "done", n ? msg("有 {n} 筆 AI 試了 {tries} 次都沒有答案，請到待確認自己選分類，或再請 AI 分類一次", { n, tries: AI_MAX_ATTEMPTS }) : null);
  return again;
}

export class SyncWorkflow extends WorkflowEntrypoint<Env, { id: string }> {
  async run(event: Readonly<WorkflowEvent<{ id: string }>>, step: WorkflowStep) {
    // The instance id is the attempt (startSync). Each step runs once: every job records its own errors, and a retry
    // would only call Mercury and the AI again.
    const run = { id: event.payload.id, attempt: event.instanceId };
    await SYNC_RUN.carryOut(this.env.DB, step, run, async () => {
      for (let i = 1; i <= MAX_ROUNDS; i++) {
        if (!(await step.do(`round ${i}`, STEP, () => runSyncRound(this.env, run)))) return;
      }
      await step.do("max rounds", STEP, () => finish(this.env.DB, run, Date.now(), "done"));
    });
  }
}

/**
 * One line of the progress: how many are done, of how many, and a sentence on it; or, when it failed, `error`, the whole
 * sentence shown (「Stripe 同步失敗：…」). A round where one source failed and another read its accounts has both: the
 * figures, and the error under them.
 */
export type ProgressLine = { error: string } | { done: number; total: number; text: string; error?: string };

/** The progress of a sync as a page shows it, all worked out and in the language of now: the page only lays it out. */
export interface SyncProgress {
  id: string;
  running: boolean;
  /** How many rounds have ended */
  round: number;
  /** Every source of the round together (src/sync/round.ts); null until one has ended */
  sync: ProgressLine | null;
  ai: ProgressLine | null;
  /** Why the whole run failed */
  failed: string | null;
  /** What is said when it ends: 「配對轉帳 2 對。全部完成（3 輪）。」, or that some of it is left for the next sync, or for the owner */
  finished: string | null;
}

/** The progress of a run as the owner sees it at `now`: one that went quiet has failed. */
export function syncProgress(row: SyncRequest, now: number): SyncProgress {
  const r = SYNC_RUN.seen(row, now);
  const started = r.round > 0;
  const accountsDone = r.accounts - r.pending_accounts;
  const aiTotal = r.classified + r.ai_remaining;
  // The lines above the sentence say what: a source or the AI that failed, an account not read to the end, 交易 the AI
  // has yet to file. Not an AI that failed on its last try: what that leaves is the owner's (`error`)
  const leftOver = !!r.sync_error || r.pending_accounts > 0 || r.ai_remaining > 0 || (!!r.ai_error && !r.error);
  const syncError = r.sync_error && said(r.sync_error);
  return {
    id: r.id,
    running: r.status === "running",
    round: r.round,
    sync: !started ? null : syncError && !r.accounts ? { error: syncError } : {
      done: accountsDone, total: r.accounts,
      text: dots(
        r.pending_accounts ? say("匯入中，{done} / {total} 個帳戶完成", { done: accountsDone, total: r.accounts }) : say("完成##進度"),
        say("新增 {inserted} 筆、更新 {updated} 筆", { inserted: r.inserted, updated: r.updated }),
      ),
      ...(syncError ? { error: syncError } : {}),
    },
    ai: !started ? null : r.ai_error ? { error: say("AI 分類失敗：{error}", { error: kept(r.ai_error) }) } : {
      done: r.classified, total: aiTotal,
      text: !aiTotal
        ? say("沒有要分類的交易")
        : r.ai_remaining
          ? say("{done} / {total} 筆", { done: r.classified, total: aiTotal })
          : say("{done} / {total} 筆，完成", { done: r.classified, total: aiTotal }),
    },
    failed: r.status === "failed" ? r.error ?? "" : null,
    // The `error` of a run that is done is what is left to the owner
    finished: r.status !== "done" ? null : sentences(
      r.paired > 0 && say("配對轉帳 {n} 對。", { n: r.paired }),
      leftOver ? say("跑了 {n} 輪，還有沒完成的部分，下次同步會再試。", { n: r.round }) : !r.error && say("全部完成（{n} 輪）。", { n: r.round }),
      r.error && say("{error}。", { error: r.error }),
    ),
  };
}
