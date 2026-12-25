// Mail to the ledger's owner. All four mails (status, reminders, month-close archive, weekly backup) go
// through here: whether mail is set up, sender and recipient, sending, how a result is worded, and laying sections
// out as plain text and HTML.
// Production uses Cloudflare's send_email binding (env.EMAIL); tests swap in a fake binding that records what was sent.
import type { Env } from "./env";
import { labels, lang, say } from "./i18n";
import { noTrailingSlash } from "./lib/util";

export interface Mail {
  subject: string;
  text: string;
  html: string;
  /** Attachments: CSV text, or a file's bytes as an ArrayBuffer (the weekly backup). `type` defaults to text/csv. */
  attachments?: { filename: string; content: string | ArrayBuffer; type?: string }[];
}

/**
 * The send_email binding reads a string attachment as base64 ("Base64 string or binary content", Cloudflare's Workers API
 * page for Email Service), so a text attachment goes out as the base64 of its UTF-8 bytes. Bytes (an ArrayBuffer)
 * are binary content and go out as they are.
 */
function base64Utf8(text: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Sends the owner a mail; throws when it cannot. */
export type Mailer = (mail: Mail) => Promise<void>;

/** What sends the owner a mail; null when mail is not set up (no binding, sender or recipient). */
export function ownerMailer(env: Env): Mailer | null {
  const { EMAIL, STATUS_EMAIL_FROM: from, STATUS_EMAIL_TO: to } = env;
  if (!EMAIL || !from || !to) return null;
  return async (m) => {
    await EMAIL.send({
      from, to, subject: m.subject, text: m.text, html: m.html,
      ...(m.attachments?.length ? { attachments: m.attachments.map((a) => ({ disposition: "attachment" as const, filename: a.filename, type: a.type ?? "text/csv", content: typeof a.content === "string" ? base64Utf8(a.content) : a.content })) } : {}),
    });
  };
}

export const emailConfigured = (env: Env) => ownerMailer(env) !== null;

/** Why a mail was not sent, or that it was */
export type MailReason =
  | "sent" | "not_configured" | "off" | "nothing_to_report" | "already_sent_today" | "nothing_due" | "not_locked"
  | "already_sent_this_week" | "no_backup" | "staging_no_backup";

const REASON_TEXT = labels<MailReason>({
  sent: "已寄出",
  not_configured: "還沒設定寄信",
  off: "設定頁把這種信關掉了",
  nothing_to_report: "今天沒有需要通知的事",
  already_sent_today: "今天已經寄過了",
  nothing_due: "沒有快到期的提醒事項",
  not_locked: "這個月還沒關帳",
  already_sent_this_week: "這週已經寄過了",
  no_backup: "這週還沒有成功的備份",
  staging_no_backup: "staging 不備份，沒有備份可寄",
});

/** What came of sending one of the mails: the same shape for every mail, each may add a few fields. */
export interface MailResult<R extends MailReason = MailReason> {
  sent: boolean;
  reason: R;
  subject?: string;
}

/** What came of it, in a sentence for a page. */
export const mailResultText = (r: MailResult) => (r.sent ? say("已寄出：{subject}", { subject: r.subject ?? "" }) : say("沒有寄出：{reason}", { reason: REASON_TEXT[r.reason] }));

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The address of a page of the site; "" when SITE_URL is not set. */
export const siteLink = (siteUrl: string | undefined, path = "/") => (siteUrl ? noTrailingSlash(siteUrl) + path : "");

export interface Section {
  title: string;
  lines: string[];
}

/** Sections laid out as a mail. All of it is escaped, so HTML in a payee or a 備註 is text. */
export function renderEmail(sections: Section[], link?: { label: string; url: string }): { text: string; html: string } {
  const text = [
    ...sections.map((s) => `■ ${s.title}\n${s.lines.map((l) => `- ${l}`).join("\n")}`),
    link?.url ? say("{name}：{value}", { name: link.label, value: link.url }) : "",
  ].filter(Boolean).join("\n\n") + "\n";
  const html =
    `<div lang="${lang()}" style="font-family:system-ui,sans-serif;font-size:14px;line-height:1.6;color:#1c1b19">` +
    sections.map((s) => `<h3 style="font-size:15px;margin:18px 0 6px">${esc(s.title)}</h3><ul style="margin:0;padding-left:20px">${s.lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>`).join("") +
    (link?.url ? `<p style="margin-top:18px"><a href="${esc(link.url)}">${esc(link.label)}</a></p>` : "") +
    `</div>`;
  return { text, html };
}
