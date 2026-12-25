// The weekly backup mail. Once a week the week's latest daily backup (the whole database, gzip) is mailed to the
// owner as an attachment, so a copy exists outside Cloudflare. A file over the attachment limit is not attached:
// the mail then says which backup it is, its size, and that it stays in R2.
// The file holds every amount and payee, so it goes only through ownerMailer, to the owner's own address.
import { ownerMailer, renderEmail, siteLink, type MailResult, type Section } from "../email";
import type { Env } from "../env";
import { msg, say } from "../i18n";
import { mailSentOn } from "../job-runs";
import { Failure } from "../lib/errors";
import { getSettings, orgName } from "../settings";
import { bizDate, weekStart } from "../lib/util";
import { BACKUP_PREFIX, backupKey, stagingSkipsBackup } from "./daily";

/**
 * The largest backup sent as an attachment. Cloudflare Email Service takes a message of at most 25 MiB, attachments
 * included (developers.cloudflare.com/email-service/platform/limits/). An attachment travels base64-encoded, about
 * 4/3 of its size, so 15 MiB leaves room for the encoding and the mail's own text. Cloudflare's own attachment
 * example stops at 18 MiB; this stays below it on purpose.
 */
export const BACKUP_ATTACHMENT_MAX_BYTES = 15 * 1024 * 1024;

/** staging_no_backup: staging without CF_API_TOKEN makes no backup to mail (`stagingSkipsBackup`). */
export interface BackupSendStats extends MailResult<"sent" | "not_configured" | "staging_no_backup" | "off" | "already_sent_this_week" | "no_backup"> {
  /** The Monday (business time zone) of the week this run belongs to; "once a week" is checked against it */
  week: string;
  /** The day of the backup the mail is about */
  backup_date?: string;
  size_bytes?: number;
  /** false: the file was over the attachment limit, and the mail only says where it is */
  attached?: boolean;
}

const KEY = /^backups\/daily\/(\d{4}-\d{2}-\d{2})\.sql\.gz$/;

/** The newest daily backup made between `from` and `to` (both YYYY-MM-DD, inclusive), or null. */
async function latestBackup(bucket: R2Bucket, from: string, to: string) {
  // Starting after the bare "backups/daily/<from>" still includes <from>.sql.gz itself, and skips every older
  // backup, so one page (at most a week of files) is enough.
  const { objects } = await bucket.list({ prefix: BACKUP_PREFIX, startAfter: `${BACKUP_PREFIX}${from}`, include: ["customMetadata"] });
  let best: { date: string; obj: R2Object } | null = null;
  for (const obj of objects) {
    const date = KEY.exec(obj.key)?.[1];
    if (date && date <= to && (!best || date > best.date)) best = { date, obj };
  }
  return best;
}

const fmtSize = (n: number) => (n < 1024 * 1024 ? say("{n} KB", { n: (n / 1024).toFixed(1) }) : say("{n} MB", { n: (n / 1024 / 1024).toFixed(1) }));

/**
 * Called by the daily schedule after the daily backup. Sends at most once a week (Monday to Sunday, business time
 * zone): on the first run of the week that finds a backup made that week, which is Monday unless that day's backup
 * failed. A failed send is not counted, so the next day tries again.
 */
export async function sendBackupEmail(env: Env, today = bizDate(), maxBytes = BACKUP_ATTACHMENT_MAX_BYTES): Promise<BackupSendStats> {
  const week = weekStart(today);
  const send = ownerMailer(env);
  if (!send) return { sent: false, reason: "not_configured", week };
  if (stagingSkipsBackup(env)) return { sent: false, reason: "staging_no_backup", week };
  const db = env.DB;
  const settings = await getSettings(db);
  if (!settings.backup_email) return { sent: false, reason: "off", week };
  if (await mailSentOn(db, "backup_email", week)) return { sent: false, reason: "already_sent_this_week", week };
  const latest = await latestBackup(env.BUCKET, week, today);
  if (!latest) return { sent: false, reason: "no_backup", week };

  const { date, obj } = latest;
  const key = backupKey(date);
  const filename = `ledger-backup-${date}.sql.gz`;
  const attached = obj.size <= maxBytes;
  let content: ArrayBuffer | null = null;
  if (attached) {
    const file = await env.BUCKET.get(key);
    if (!file) throw new Failure(msg("R2 裡找不到 {key}", { key }));
    content = await file.arrayBuffer();
  }

  const sha256 = obj.customMetadata?.sha256;
  const sections: Section[] = [
    {
      title: say("{date} 的資料庫備份", { date }),
      lines: [
        say("整個帳本資料庫匯出的 SQL，用 gzip 壓縮：所有交易（含 Mercury 給的原始資料）、會計科目、規則、設定、操作紀錄和 AI 對話。不含收據檔案"),
        say("大小：{size}（{bytes} bytes）", { size: fmtSize(obj.size), bytes: obj.size }),
        ...(sha256 ? [say("{name}：{value}", { name: "SHA-256", value: sha256 })] : []),
        say("R2 的位置：{key}", { key }),
        attached
          ? say("附件：{file}", { file: filename })
          : say("檔案超過寄信的附件上限（{max}），這封信沒有附上。檔案在 R2，可以從 Cloudflare 後台下載", { max: fmtSize(maxBytes) }),
      ],
    },
    {
      title: say("還原"),
      lines: [
        say("解壓（gunzip）後匯入新的資料庫：{command}", { command: `npx wrangler d1 execute <${say("新資料庫")}> --remote --file=backup.sql` }),
        say("步驟見 docs/deployment.md 的「Restore」"),
      ],
    },
    { title: say("保管"), lines: [say("檔案裡有所有金額和交易對象，只寄到你這個信箱。請不要轉寄")] },
  ];
  const org = orgName(settings);
  const subject = attached ? say("{org}：每週備份 {date}", { org, date }) : say("{org}：每週備份 {date}（檔案太大，沒有附上）", { org, date });
  await send({
    subject,
    ...renderEmail(sections, { label: say("打開帳本"), url: siteLink(env.SITE_URL) }),
    ...(content ? { attachments: [{ filename, content, type: "application/gzip" }] } : {}),
  });
  return { sent: true, reason: "sent", week, backup_date: date, size_bytes: obj.size, attached, subject };
}
