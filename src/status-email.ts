// 每日狀態信：每天排程跑完後寄。預設只在有警示時寄，另外每週一固定寄一封，沒收到信就表示系統可能停了。
import { triage, type Severity } from "./alerts";
import { ownerMailer, renderEmail, siteLink, type MailResult, type Section } from "./email";
import type { Env } from "./env";
import { getSettings, orgName, type Settings } from "./settings";
import { bizDate, fmtMoney, monthStart, periodOf } from "./lib/util";
import { buildReport } from "./reports/report";
import { mailSentOn } from "./job-runs";
import { loadStatus, syncSummary, type StatusEnv } from "./status";

export type EmailMode = Settings["email_mode"];


export interface StatusContent {
  subject: string;
  text: string;
  html: string;
  /** 有未處理的 warning 或 error 警示，值得今天就寄。開了提醒通知信時，提醒事項的警示不算（它們有自己的信） */
  attention: boolean;
}

const SEVERITY: Record<Severity, string> = { error: "錯誤", warning: "注意", info: "提醒" };

export async function buildStatus(env: StatusEnv, today: string, siteUrl = ""): Promise<StatusContent> {
  const db = env.DB;
  const [settings, status, report] = await Promise.all([getSettings(db), loadStatus(env, today, { alerts: 20, upcoming: 5 }), buildReport(db, monthStart(today), today)]);
  const { alerts, review, upcoming, lastSync, backup } = status;
  const { urgent, attention } = triage(alerts, settings.reminder_email);
  const org = orgName(settings);
  const subject = urgent ? `${org}：${urgent} 件要處理（${today}）` : `${org}：一切正常（${today}）`;

  const sections: Section[] = [];
  if (alerts.length) sections.push({ title: "需要你處理", lines: alerts.map((a) => `【${SEVERITY[a.severity]}】${a.message}`) });
  const soon = upcoming.filter((d) => d.due.days <= 60);
  if (soon.length) sections.push({ title: "近期提醒事項", lines: soon.map((d) => `${d.due_date} ${d.title}（${d.due.text}）`) });
  sections.push({
    title: `${periodOf(today)} 本月至今`,
    lines: [
      `收入 ${fmtMoney(report.totals.income_cents)}、費用 ${fmtMoney(report.totals.expense_cents)}、淨利 ${fmtMoney(report.totals.net_cents)}`,
      `待確認 ${review} 筆`,
    ],
  });
  sections.push({
    title: "系統狀態",
    lines: [
      `上次同步：${syncSummary(lastSync)}`,
      backup.off ? `備份：${backup.off}` : `上次成功備份：${backup.last ? bizDate(backup.last.at) : "沒有"}`,
    ],
  });

  const { text, html } = renderEmail(sections, { label: "打開帳本", url: siteLink(siteUrl) });
  return { subject, text, html, attention };
}

/** 依設定決定今天要不要寄。週一一定寄（關閉時除外），讓你知道系統還在跑。 */
export function shouldSend(mode: EmailMode, attention: boolean, today: string): boolean {
  if (mode === "off") return false;
  if (mode === "daily") return true;
  const monday = new Date(today + "T00:00:00Z").getUTCDay() === 1;
  return attention || monday;
}

export interface SendStats extends MailResult<"sent" | "not_configured" | "off" | "nothing_to_report" | "already_sent_today"> {
  /** 寄的是哪一天的狀態信（懷俄明州時間）；同一天只寄一次就是看這個 */
  date: string;
}

/** 寄狀態信。force = 設定頁的測試信：不看設定、不看今天寄過沒。 */
export async function sendStatusEmail(env: Env, today = bizDate(), force = false): Promise<SendStats> {
  const send = ownerMailer(env);
  if (!send) return { sent: false, reason: "not_configured", date: today };
  const db = env.DB;
  const { email_mode } = await getSettings(db);
  if (!force) {
    if (email_mode === "off") return { sent: false, reason: "off", date: today };
    const already = await mailSentOn(db, "status_email", today);
    if (already) return { sent: false, reason: "already_sent_today", date: today };
  }
  const c = await buildStatus(env, today, env.SITE_URL);
  if (!force && !shouldSend(email_mode, c.attention, today)) return { sent: false, reason: "nothing_to_report", date: today };
  await send(c);
  return { sent: true, reason: "sent", date: today, subject: c.subject };
}
