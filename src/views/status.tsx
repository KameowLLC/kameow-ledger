// Pieces of the ledger's state that more than one page shows: the progress of a background sync, the link from a 警示 to
// where it is dealt with and what 餘額核對 says of an account (總覽, 對帳), and how soon a 提醒事項 is due (總覽, 提醒事項).
import { alertTarget, type Alert } from "../alerts";
import type { DueStatus } from "../deadlines";
import { capital, say } from "../i18n";
import type { BalanceRow } from "../ledger/reconcile";
import { fmtMoney } from "../lib/util";
import type { ProgressLine, SyncProgress } from "../sync-workflow";

const Progress = ({ label, done, total, text }: { label: string; done: number; total: number; text: string }) => (
  <div class="prog">
    <span class="prog-label">{label}</span>
    <progress max={Math.max(total, 1)} value={total ? Math.min(done, total) : 1} aria-label={label} />
    <span class="prog-text">{text}</span>
  </div>
);

const ProgressRow = ({ label, p }: { label: string; p: ProgressLine | null }) =>
  !p ? null : (
    <>
      {"done" in p && <Progress label={label} done={p.done} total={p.total} text={p.text} />}
      {p.error && <div class="prog-err">{p.error}</div>}
    </>
  );

/**
 * The progress of a background sync. While it runs it reads itself again after 2 seconds, and every 10 while a read gets
 * no answer; with nothing running it is hidden (pressing 立刻同步 shows 「同步中…」).
 */
export const SyncStatus = ({ p }: { p?: SyncProgress | null }) => {
  const attrs = p?.running ? { "hx-get": `/sync/${p.id}`, "hx-trigger": "load delay:2s, every 10s", "hx-target": "this", "hx-swap": "outerHTML" } : {};
  return (
    <div id="sync-status" class={`sync-status small muted${p ? "" : " idle"}`} aria-live="polite" {...attrs}>
      <span class="busy">{say("同步中…")}</span>
      {p && (
        <>
          {p.running && <div>{p.round > 0 ? say("背景同步中（第 {n} 輪）…可以離開這一頁，同步會繼續跑完。", { n: p.round + 1 }) : say("背景同步中…可以離開這一頁，同步會繼續跑完。")}</div>}
          <ProgressRow label={say("同步")} p={p.sync} />
          <ProgressRow label={say("AI 分類")} p={p.ai} />
          {p.failed != null && <div class="prog-err">{say("背景同步失敗：{error}", { error: p.failed })}</div>}
          {/* An empty address is the page it stands on (總覽, 對帳) */}
          {p.finished && <div>{p.finished}{say("##句間")}<a href="">{say("重新整理")}</a></div>}
        </>
      )}
    </div>
  );
};

/** Where the owner deals with a 警示; nothing when that is the page it is shown on (`here`). */
export const AlertLink = ({ a, here }: { a: Alert; here?: string }) => {
  const t = alertTarget(a);
  return t && t.href !== here ? <a href={t.href}>{say(t.label)}</a> : null;
};

/** What 餘額核對 says of an account now. */
export const BalanceChip = ({ b }: { b: BalanceRow }) =>
  b.result === "matched" ? <span class="chip ok">{say("一致")}</span>
  : b.result === "mismatched" ? <span class="chip err" title={say("銀行 {amount}", { amount: fmtMoney(b.source_cents!) })}>{b.last_matched ? say("不一致（最後一致：{date}）", { date: b.last_matched }) : say("不一致（最後一致：無）")}</span>
  : b.result === "unread" ? <span class="chip warn" title={say("交易還在匯入，或上次同步沒讀完；讀完才能核對餘額")}>{say("交易還沒讀完")}</span>
  : <span class="chip">{say("還沒有銀行餘額")}</span>;

/** How many days are left. Its colour follows the same rule as the 警示 on 總覽 (dueStatus in src/deadlines.ts). */
export const DueChip = ({ due }: { due: DueStatus }) => <span class={`chip ${due.tone}`}>{capital(due.text)}</span>;
