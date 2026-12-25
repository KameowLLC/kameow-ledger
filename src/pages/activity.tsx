// The 紀錄 page: scheduled jobs (sync_runs), Mercury webhooks (webhook_events) and the audit log (audit_log) in one
// timeline. How an operation's change reads is the audit module's (changeLines in src/lib/audit.ts).
import type { FC } from "hono/jsx";
import { labels, named, said, say, type Label } from "../i18n";
import { jobLabel, seenRun, statsSummary, type JobRun } from "../job-runs";
import { ACTOR_LABEL, actionInWords, changeLines } from "../lib/audit";
import { fmtDateTime } from "../lib/util";
import { PageHead, Tabs } from "../views/ui";
import { eventTxns, type EventTxn, type WebhookOutcome } from "../webhook-delivery";
import { page, pageRoutes } from "./page";

export const ACTIVITY_TABS = [
  ["all", "全部##頁籤"],
  ["jobs", "排程與同步"],
  ["webhook", "Webhook"],
  ["ops", "操作"],
] as const satisfies readonly (readonly [string, Label])[];
export type ActivityTab = (typeof ACTIVITY_TABS)[number][0];
export const PAGE_SIZE = 100;

export interface ActivityRow {
  src: "job" | "webhook" | "audit";
  id: string;
  at: string;
  a: string; // job / event_type / action
  b: string | null; // status / outcome / entity
  c: string | null; // error / resource_id / entity_id
  d: string | null; // stats_json / source (mercury, stripe) / before_json
  e: string | null; // finished_at / — / after_json
  f: string | null; // — / — / actor
}

const PARTS: Record<"job" | "webhook" | "audit", string> = {
  job: "SELECT 'job' AS src, id, started_at AS at, job AS a, status AS b, error AS c, stats_json AS d, finished_at AS e, NULL AS f FROM sync_runs",
  webhook: "SELECT 'webhook' AS src, id, received_at AS at, event_type AS a, outcome AS b, resource_id AS c, source AS d, NULL AS e, NULL AS f FROM webhook_events",
  audit: "SELECT 'audit' AS src, id, at, action AS a, entity AS b, entity_id AS c, before_json AS d, after_json AS e, actor AS f FROM audit_log",
};
const TAB_PARTS: Record<ActivityTab, (keyof typeof PARTS)[]> = { all: ["job", "webhook", "audit"], jobs: ["job"], webhook: ["webhook"], ops: ["audit"] };

export interface ActivityPage {
  tab: ActivityTab;
  page: number;
  rows: ActivityRow[];
  hasNext: boolean;
  /** For each webhook row, by its id: the 交易 it is about (the sender's ids, and this ledger's 交易 for them) */
  txnsOf: Map<string, EventTxn[]>;
}

/** One page of the timeline, newest first. One row more is read to know whether there is a next page. */
export async function loadActivity(db: D1Database, tab: ActivityTab, page: number): Promise<ActivityPage> {
  const sql = TAB_PARTS[tab].map((k) => PARTS[k]).join(" UNION ALL ");
  const { results } = await db.prepare(`${sql} ORDER BY at DESC, id DESC LIMIT ? OFFSET ?`).bind(PAGE_SIZE + 1, (page - 1) * PAGE_SIZE).all<ActivityRow>();
  const rows = results.slice(0, PAGE_SIZE);
  // A webhook event names the sender's 交易 (src/webhook-delivery.ts): link to this ledger's 交易 for them
  const hooks = rows.filter((r) => r.src === "webhook");
  const txns = await eventTxns(db, hooks.map((r) => ({ source: r.d, resourceId: r.c })));
  return { tab, page, rows, hasNext: results.length > PAGE_SIZE, txnsOf: new Map(hooks.map((r, i) => [r.id, txns[i]])) };
}

/** A request not processed, by its kind: it has no event */
const WEBHOOK_LABEL = labels({ verify: "驗證請求", no_secret: "還沒設密鑰（沒處理）", rejected: "被拒絕" });
/** The answer such a request was given, as it is noted (noteUnprocessed): its status, then its words */
const answerGiven = (outcome: string) => outcome.replace(/^(\d{3} )?(.*)$/s, (_, status = "", words) => status + said(words));
/** What became of an event's 交易, and whether it is one to look at. */
const OUTCOME: Record<WebhookOutcome, { label: Label; kind: "ok" | "warn" | "" }> = {
  ingested: { label: "已寫入", kind: "ok" },
  unchanged: { label: "沒有變更", kind: "ok" },
  blocked: { label: "月份已關帳，沒寫入", kind: "warn" },
  ignored: { label: "和交易無關，略過", kind: "" },
  not_found: { label: "來源沒有這筆", kind: "warn" },
  unknown_account: { label: "帳上還沒有這個帳戶，等每日同步", kind: "" },
  other_account: { label: "已記在別的帳戶，沒寫入", kind: "warn" },
  bad_date: { label: "日期看不懂，沒寫入", kind: "warn" },
};
const short = (v: unknown, max = 60): string => {
  if (v == null) return say("（空）");
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > max ? s.slice(0, max) + "…" : s;
};
/** This is a list: an operation shows its first lines here, with long values cut; the 交易 page shows them whole. */
const MAX_LINES = 5;

const auditLink = (entity: string, id: string): string | null =>
  entity === "transaction" ? `/transactions/${id}`
  : entity === "deadline" ? "/deadlines"
  : entity === "category" ? `/categories/${id}`
  : entity === "period" ? "/periods"
  : entity === "rule" ? `/rules#rule-${id}`
  : entity === "settings" ? "/settings"
  : null;

const Chip = ({ kind, children }: { kind: "ok" | "err" | "warn" | ""; children: string }) => <span class={`chip ${kind}`}>{children}</span>;

export const ActivityTable = ({ rows, txnsOf }: { rows: ActivityRow[]; txnsOf: Map<string, EventTxn[]> }) => (
  <div class="tablewrap">
    <table class="cards activity">
      <thead><tr><th>{say("時間")}</th><th>{say("類型")}</th><th>{say("內容")}</th><th>{say("結果")}</th></tr></thead>
      <tbody>
        {rows.length === 0 && <tr><td colspan={4} class="muted">{say("還沒有紀錄。")}</td></tr>}
        {rows.map((r) => {
          const when = <td style="white-space:nowrap" class="small">{fmtDateTime(r.at) ?? r.at}</td>;
          if (r.src === "job") {
            const { status, error } = seenRun({ status: r.b as JobRun["status"], started_at: r.at, error: r.c });
            const secs = r.e ? Math.max(0, Math.round((Date.parse(r.e) - Date.parse(r.at)) / 1000)) : null;
            return (
              <tr>
                {when}
                <td><span class="chip">{say("排程與同步")}</span></td>
                <td>
                  {jobLabel(r.a)}
                  {/* A run that failed in part has both: what went wrong, and what it did */}
                  {error && <div class="small" style="color:var(--err)">{short(error, 200)}</div>}
                  <div class="small muted">{statsSummary(r.d)}</div>
                </td>
                <td>{status === "ok" ? <Chip kind="ok">{say("成功")}</Chip> : status === "failed" ? <Chip kind="err">{say("失敗")}</Chip> : <Chip kind="warn">{say("執行中")}</Chip>}{secs != null && <div class="small muted">{say("{n} 秒", { n: secs })}</div>}</td>
              </tr>
            );
          }
          if (r.src === "webhook") {
            const event = !Object.hasOwn(WEBHOOK_LABEL, r.a);
            const what = named(WEBHOOK_LABEL, r.a);
            const stripe = r.d === "stripe";
            // A request not processed keeps the answer it was given ("401 …"); an event, what became of its 交易
            const outcome = event ? OUTCOME[r.b as WebhookOutcome] : undefined;
            const kind = r.a === "rejected" ? "err" : (outcome?.kind ?? (r.a === "verify" ? "ok" : "warn"));
            return (
              <tr>
                {when}
                <td><span class="chip">{say("Webhook")}</span></td>
                <td>
                  {stripe ? say("{name}：{value}", { name: "Stripe", value: what }) : what}
                  {(txnsOf.get(r.id) ?? []).map(({ id, txn }) => (
                    <div class="small muted">{txn ? <a href={`/transactions/${txn}`}>{say("查看交易")}</a> : `${stripe ? say("Stripe 餘額異動") : say("Mercury 交易")} ${id}`}</div>
                  ))}
                </td>
                <td><Chip kind={kind}>{outcome ? say(outcome.label) : short(r.b && answerGiven(r.b), 100)}</Chip></td>
              </tr>
            );
          }
          const entity = r.b ?? "";
          const link = auditLink(entity, r.c ?? "");
          const what = actionInWords(r.a, entity);
          const diff = changeLines({ entity, before_json: r.d, after_json: r.e }, { short: true }).slice(0, MAX_LINES);
          return (
            <tr>
              {when}
              <td><span class="chip">{say("操作##一個")}</span></td>
              <td>
                {link ? <a href={link}>{what}</a> : what}
                {diff.length > 0 && <div class="small muted">{diff.map((x) => <div>{x}</div>)}</div>}
              </td>
              <td class="small">{named(ACTOR_LABEL, r.f)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  </div>
);

/** A tab's address, at one of its pages */
const href = (t: string, p = 1) => `/activity?${new URLSearchParams({ ...(t !== "all" ? { tab: t } : {}), ...(p > 1 ? { page: String(p) } : {}) }).toString()}`;

export const ActivityView: FC<ActivityPage> = ({ tab, page: pageNo, rows, hasNext, txnsOf }) => (
  <>
    <PageHead title={say("紀錄")} sub={say("每日同步和其他排程工作、Mercury 和 Stripe 的 webhook、你在網站上的操作，新的在前。")} />
    <div class="toolbar">
      <Tabs label={say("紀錄的種類")} items={ACTIVITY_TABS.map(([k, label]): [string, string, boolean] => [href(k), say(label), k === tab])} />
      <span class="small muted">{say("webhook 紀錄保留 30 天，其他紀錄一直保留。")}</span>
    </div>
    <ActivityTable rows={rows} txnsOf={txnsOf} />
    <div class="pager">
      {pageNo > 1 && <a href={href(tab, pageNo - 1)}>{say("← 較新")}</a>}
      <span class="muted small">{say("第 {n} 頁", { n: pageNo })}</span>
      {hasNext && <a href={href(tab, pageNo + 1)}>{say("較舊 →")}</a>}
    </div>
  </>
);

export const activityRoutes = pageRoutes();

activityRoutes.get("/activity", async (c) => {
  const q = c.req.query();
  const tab = (ACTIVITY_TABS.find(([k]) => k === q.tab)?.[0] ?? "all") as ActivityTab;
  const pageNo = Math.max(1, Math.min(1000, Number(q.page) || 1));
  return page(c, say("紀錄"), <ActivityView {...await loadActivity(c.env.DB, tab, pageNo)} />);
});
