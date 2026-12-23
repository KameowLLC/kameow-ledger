// 提醒事項通知信: one mail a day with every 提醒事項 due a notice, the overdue first. Which are due one, and the record
// of what was sent, are the 提醒事項 module's (src/deadlines.ts: dueNotices, noticesSent); this file lays the mail out
// and sends it.
import { URGENT_DAYS, dueNotices, dueText as left, noticesSent, type Level, type Notice } from "./deadlines";
import { ownerMailer, renderEmail, siteLink, type MailResult, type Section } from "./email";
import type { Env } from "./env";
import { getSettings, orgName } from "./settings";

const GROUPS: [Level, string][] = [
  ["deadline_overdue", "已經逾期"],
  ["deadline_urgent", `${URGENT_DAYS} 天內到期`],
  ["deadline", "快到期"],
];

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
  const sections: Section[] = GROUPS.map(([level, title]) => ({
    title,
    lines: due.filter((x) => x.level === level).map(({ deadline: d }) => `${d.due_date} ${d.title}（${left(d.due_date, today)}）${d.note ? `：${d.note}` : ""}`),
  })).filter((s) => s.lines.length);
  const org = orgName(settings);
  const overdue = due.filter((x) => x.level === "deadline_overdue").length;
  const first = due[0].deadline;
  const subject = due.length === 1
    ? `${org} 提醒：${first.title}（${left(first.due_date, today)}）`
    : `${org} 提醒：${due.length} 件事項${overdue ? `，其中 ${overdue} 件已逾期` : "快到期"}`;
  return { subject, ...renderEmail(sections, { label: "打開提醒事項", url: siteLink(siteUrl, "/deadlines") }), items: due };
}

export interface ReminderSendStats extends MailResult<"sent" | "not_configured" | "off" | "nothing_due"> {
  /** 這封信涵蓋幾件事項 */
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
