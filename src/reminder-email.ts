// 提醒事項通知信: one mail a day with every 提醒事項 due a notice, the overdue first. Which are due one, and the record
// of what was sent, are the 提醒事項 module's (src/deadlines.ts: dueNotices, noticesSent); this file lays the mail out
// and sends it.
import { URGENT_DAYS, dueNotices, dueText as left, noticesSent, type Level, type Notice } from "./deadlines";
import { ownerMailer, renderEmail, siteLink, type MailResult, type Section } from "./email";
import type { Env } from "./env";
import { msg, say, type Message } from "./i18n";
import { getSettings, orgName } from "./settings";

const GROUPS: Record<Level, Message> = { deadline_overdue: msg("已經逾期"), deadline_urgent: msg("{n} 天內到期", { n: URGENT_DAYS }), deadline: msg("快到期") };

export interface ReminderMail {
  subject: string;
  text: string;
  html: string;
  /** The notices this mail carries */
  items: Notice[];
}

/** The mail of the 提醒事項 due a notice today, or null when there are none. Writes nothing. */
export async function buildReminderMail(db: D1Database, today: string, siteUrl = ""): Promise<ReminderMail | null> {
  const [settings, due] = await Promise.all([getSettings(db), dueNotices(db, today)]);
  if (!due.length) return null;
  const line = ({ deadline: d }: Notice) => {
    const says = { date: d.due_date, title: d.title, left: left(d.due_date, today) };
    return d.note ? say("{date} {title}（{left}）：{note}", { ...says, note: d.note }) : say("{date} {title}（{left}）", says);
  };
  const sections: Section[] = (Object.keys(GROUPS) as Level[])
    .map((level) => ({ title: say(GROUPS[level]), lines: due.filter((x) => x.level === level).map(line) }))
    .filter((s) => s.lines.length);
  const org = orgName(settings);
  const overdue = due.filter((x) => x.level === "deadline_overdue").length;
  const first = due[0].deadline;
  const n = due.length;
  const subject = n === 1
    ? say("{org} 提醒：{title}（{left}）", { org, title: first.title, left: left(first.due_date, today) })
    : overdue
      ? say("{org} 提醒：{n} 件事項，其中 {overdue} 件已逾期", { org, n, overdue })
      : say("{org} 提醒：{n} 件事項快到期", { org, n });
  return { subject, ...renderEmail(sections, { label: say("打開提醒事項"), url: siteLink(siteUrl, "/deadlines") }), items: due };
}

export interface ReminderSendStats extends MailResult<"sent" | "not_configured" | "off" | "nothing_due"> {
  /** How many 提醒事項 the mail carries */
  count?: number;
}

/**
 * The daily job calls it with its day. The notices are recorded only after the mail went out (or when there is none
 * to send): a failed send changes nothing, and the next run tries again.
 */
export async function sendReminderEmail(env: Env, today: string): Promise<ReminderSendStats> {
  const send = ownerMailer(env);
  if (!send) return { sent: false, reason: "not_configured" };
  const db = env.DB;
  if (!(await getSettings(db)).reminder_email) return { sent: false, reason: "off" };
  const mail = await buildReminderMail(db, today, env.SITE_URL);
  if (mail) await send(mail);
  await noticesSent(db, mail?.items ?? [], today);
  if (!mail) return { sent: false, reason: "nothing_due" };
  return { sent: true, reason: "sent", count: mail.items.length, subject: mail.subject };
}
