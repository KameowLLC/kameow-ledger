// The daily status mail, sent when the daily schedule has run. By default only when there is a 警示, and every Monday
// whatever there is, so that no mail means the system may have stopped.
import { triage, type Severity } from "./alerts";
import { ownerMailer, renderEmail, siteLink, type MailResult, type Section } from "./email";
import type { Env } from "./env";
import { labels, say } from "./i18n";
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
  /** A warning or an error is open, which is worth a mail today. A 提醒事項's 警示 does not count while its own mail is on */
  attention: boolean;
}

const SEVERITY = labels<Severity>({ error: "錯誤", warning: "注意", info: "提醒" });

export async function buildStatus(env: StatusEnv, today: string, siteUrl = ""): Promise<StatusContent> {
  const db = env.DB;
  const [settings, status, report] = await Promise.all([getSettings(db), loadStatus(env, today, { alerts: 20, upcoming: 5 }), buildReport(db, monthStart(today), today)]);
  const { alerts, review, upcoming, lastSync, backup } = status;
  const { urgent, attention } = triage(alerts, settings.reminder_email);
  const org = orgName(settings);
  const subject = urgent ? say("{org}：{n} 件要處理（{date}）", { org, n: urgent, date: today }) : say("{org}：一切正常（{date}）", { org, date: today });

  const sections: Section[] = [];
  if (alerts.length) sections.push({ title: say("需要你處理"), lines: alerts.map((a) => say("【{severity}】{message}", { severity: SEVERITY[a.severity], message: a.message })) });
  const soon = upcoming.filter((d) => d.due.days <= 60);
  if (soon.length) sections.push({ title: say("近期提醒事項"), lines: soon.map((d) => say("{date} {title}（{left}）", { date: d.due_date, title: d.title, left: d.due.text })) });
  sections.push({
    title: say("{period} 本月至今", { period: periodOf(today) }),
    lines: [
      say("收入 {income}、費用 {expenses}、淨利 {net}", { income: fmtMoney(report.totals.income_cents), expenses: fmtMoney(report.totals.expense_cents), net: fmtMoney(report.totals.net_cents) }),
      say("待確認 {n} 筆", { n: review }),
    ],
  });
  sections.push({
    title: say("系統狀態"),
    lines: [
      say("上次同步：{result}", { result: syncSummary(lastSync) }),
      backup.off ? say("備份：{status}", { status: backup.off }) : backup.last ? say("上次成功備份：{date}", { date: bizDate(backup.last.at) }) : say("還沒有成功的備份"),
    ],
  });

  const { text, html } = renderEmail(sections, { label: say("打開帳本"), url: siteLink(siteUrl) });
  return { subject, text, html, attention };
}

/** Whether the setting has it sent today. Always on a Monday (unless it is off), so the owner knows the system runs. */
export function shouldSend(mode: EmailMode, attention: boolean, today: string): boolean {
  if (mode === "off") return false;
  if (mode === "daily") return true;
  const monday = new Date(today + "T00:00:00Z").getUTCDay() === 1;
  return attention || monday;
}

export interface SendStats extends MailResult<"sent" | "not_configured" | "off" | "nothing_to_report" | "already_sent_today"> {
  /** The day the mail is about (Wyoming time): it is sent once for each */
  date: string;
}

/** Sends the status mail. `force`: the 設定 page's test mail, whatever the setting says and also when today's was sent. */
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
