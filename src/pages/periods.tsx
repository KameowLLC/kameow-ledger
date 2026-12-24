// The 關帳 page: a card for every month that has 已入帳 交易 or is closed, newest first. What still stands in the way of closing a
// month today is shown up front: the accounts' problems (the same for every month) once above the cards, and each month
// not closed its own, or that it can be closed. 關帳 is offered once a month has ended, disabled with the reasons while
// the close check refuses it; a closed month offers 解除 (with a reason) and the archive email's resend. A 關帳 refused
// anyway (the page had gone stale) says every reason.
import type { FC } from "hono/jsx";
import { emailConfigured, mailResultText } from "../email";
import type { Env } from "../env";
import { closeMonth, resendArchiveEmail } from "../ledger/close-month";
import { UNLOCK_REASON, checkClose, closeBoard, unlockPeriod, type BoardMonth, type CloseBoard, type CloseCheck } from "../ledger/periods";
import { LedgerError } from "../lib/errors";
import { str } from "../lib/form";
import { bizDate, monthEnd } from "../lib/util";
import { monthReportLink } from "../reports/period";
import { Send } from "../views/send";
import { PageHead, Tiles } from "../views/ui";
import { page, pageRoutes } from "./page";

/** The close board for today (closeBoard): its accounts' problems shown once above the cards, a card per month */
export interface PeriodsPage extends CloseBoard {
  /** Email is set up, so a closed month offers to send its archive email again */
  archiveEmail: boolean;
}

export async function loadPeriods(env: Env, today: string): Promise<PeriodsPage> {
  return { ...(await closeBoard(env.DB, today)), archiveEmail: emailConfigured(env) };
}

const STATE_CHIP: Record<BoardMonth["state"], { cls: string; label: string }> = {
  closed: { cls: "chip ok", label: "已關帳" },
  in_progress: { cls: "chip", label: "進行中" },
  closable: { cls: "chip ok", label: "可以關帳" },
  unclosed: { cls: "chip warn", label: "未關帳" },
};

/** What a month's close check says on its card: that it can be closed, its own problems, or that it waits only on the accounts */
const CheckLine: FC<{ check: CloseCheck }> = ({ check }) =>
  check.ok ? (
    <div class="small pos">沒有待處理的事</div>
  ) : check.month.length ? (
    <ul class="blockers small">{check.month.map((x) => <li>{x}</li>)}</ul>
  ) : (
    <div class="small">只差上方的帳戶問題</div>
  );

export const PeriodsView: FC<PeriodsPage> = ({ months: periods, archiveEmail, accounts }) => (
  <>
    <PageHead title="關帳" sub="關帳後那個月的交易不能再改，數字交給會計師之後就不會變。要更正分類，在交易明細用「調整」。" />
    {accounts.length > 0 && (
      <div class="alert"><div>關帳前要先處理的帳戶問題（每個月份都一樣）：<ul>{accounts.map((x) => <li>{x}</li>)}</ul><a href="/reconciliation">去對帳</a></div></div>
    )}
    <Tiles items={[
      { k: "可以關帳", v: `${periods.filter((p) => p.state === "closable").length} 個月`, s: "月份結束了，也沒有待處理的事" },
      { k: "還沒關帳", v: `${periods.filter((p) => p.state === "in_progress" || p.state === "unclosed").length} 個月`, s: "還在進行，或還有事要處理" },
      { k: "已關帳", v: `${periods.filter((p) => p.state === "closed").length} 個月`, s: "數字不會再變" },
    ]} />
    {periods.length === 0 && <p class="muted">還沒有交易。</p>}
    <div class="period-cards">
      {periods.map((p) => {
        const chip = STATE_CHIP[p.state];
        return (
          <article class="panel period-card" id={`p-${p.period}`}>
            <div class="hd">
              {monthEnd(p.period) ? <a href={monthReportLink(p.period)}>{p.period}</a> : <span>{p.period} <span class="chip err" title="這個月份有交易的日期格式不對">日期格式不對</span></span>}
              <span class={chip.cls}>{chip.label}</span>
            </div>
            <dl class="acct-facts small">
              <div><dt>已入帳</dt><dd>{p.n} 筆</dd></div>
              <div><dt>待處理</dt><dd>{p.open > 0 ? <a href="/review">{p.open} 筆</a> : "0 筆"}</dd></div>
            </dl>
            <div class="period-state">
              {p.locked_at ? <div class="small muted">{bizDate(p.locked_at)} 關帳，數字不會再變</div> : p.check && <CheckLine check={p.check} />}
            </div>
            <div class="period-actions">
              {p.locked_at ? (
                <>
                  <Send to={`/periods/${p.period}/unlock`}>
                    <div class="row">
                      <input type="text" name="reason" placeholder="解除原因" aria-label={`解除 ${p.period} 關帳的原因`} {...UNLOCK_REASON.input} />
                      <button class="ghost" type="submit">解除</button>
                    </div>
                  </Send>
                  {archiveEmail && (
                    <div class="row">
                      <Send to={`/periods/${p.period}/archive-email`} into={`#arc-${p.period}`}><button class="ghost" type="submit">寄封存信</button></Send>
                      <span class="small" id={`arc-${p.period}`}></span>
                    </div>
                  )}
                </>
              ) : p.state !== "in_progress" ? (
                <Send to={`/periods/${p.period}/lock`}>
                  <button type="submit" disabled={!p.check?.ok} title={p.check?.ok ? undefined : p.check?.problems.join("；")}>關帳</button>
                </Send>
              ) : null}
            </div>
          </article>
        );
      })}
    </div>
  </>
);

export const periodsRoutes = pageRoutes();

periodsRoutes.get("/periods", async (c) => page(c, "關帳", <PeriodsView {...await loadPeriods(c.env, bizDate())} />));

periodsRoutes.post("/periods/:period/lock", async (c) => {
  const period = c.req.param("period");
  const r = await closeMonth(c.env, period, bizDate());
  if (!r.ok) throw new LedgerError([`${period} 不能關帳：`, ...r.problems.map((p) => `・${p}`)].join("\n"), 409);
  return c.redirect("/periods", 303);
});

// Sends the archive email again: after a failed send, when email was not set up at the close, or when closing
// December found earlier months still open. It runs as the archive_email job, like the first send.
periodsRoutes.post("/periods/:period/archive-email", async (c) => {
  const r = await resendArchiveEmail(c.env, c.req.param("period"));
  if (!r.ok || !r.stats) return c.html(<span class="neg">寄信失敗：{r.error}</span>);
  return c.html(<span class={r.stats.sent ? "" : "neg"}>{mailResultText(r.stats)}</span>);
});

periodsRoutes.post("/periods/:period/unlock", async (c) => {
  await unlockPeriod(c.env.DB, c.req.param("period"), str((await c.req.parseBody()).reason), bizDate());
  return c.redirect("/periods", 303);
});

periodsRoutes.get("/periods/:period/check", async (c) => c.json(await checkClose(c.env.DB, c.req.param("period"), bizDate())));
