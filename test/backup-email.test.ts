import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { openAlerts } from "../src/alerts";
import { BACKUP_ATTACHMENT_MAX_BYTES, sendBackupEmail } from "../src/backup/weekly-email";
import type { Env } from "../src/env";
import { runDaily } from "../src/jobs";
import { runJob } from "../src/job-runs";
import { bizDate } from "../src/lib/util";
import { backups, brokenMail, envWith, mailer, staging, type SentMail } from "./env";
import { count, db, freshDb, setSetting, urlOf } from "./helpers";

beforeEach(freshDb);

// Made-up dump: the payee must stay inside the attachment, never in the mail's own text.
const SQL = "INSERT INTO transactions (payee_raw, amount_cents) VALUES ('Example Coffee Roasters', -1234);\n".repeat(20);
const gzip = (s: string) => new Response(new Blob([s]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
const SHA = "ab".repeat(32);

/** A daily backup in R2, stored the way src/backup/daily.ts stores it. */
async function backup(date: string, body?: ArrayBuffer) {
  const gz = body ?? (await gzip(SQL));
  await env.BUCKET.put(`backups/daily/${date}.sql.gz`, gz, { httpMetadata: { contentType: "application/gzip" }, customMetadata: { sha256: SHA } });
  return gz;
}

/** Runs the mail the way the daily schedule does, so the week's sync_runs record is written. */
const run = (E: Env, day: string, max?: number) => runJob(db(), "backup_email", () => sendBackupEmail(E, day, max));
const backupMails = (sent: SentMail[]) => sent.filter((m) => m.subject.includes("每週備份"));
/** The fake binding records whatever the code passed; the backup goes as binary content. */
const bytes = (content: unknown) => new Uint8Array(content as ArrayBuffer);

// 2026-03-16 is a Monday.
const MON = "2026-03-16";

describe("每週備份信", () => {
  it("這週第一次有備份時寄出：附上這週最新的備份檔，只寄給主人；內文沒有交易內容", async () => {
    const { sent, E } = mailer();
    await backup("2026-03-15", await gzip("last week")); // Sunday: last week
    const gz = await backup(MON);
    const r = await sendBackupEmail(E, MON);
    expect(r).toMatchObject({ sent: true, reason: "sent", week: MON, backup_date: MON, size_bytes: gz.byteLength, attached: true, subject: `Ledger Book：每週備份 ${MON}` });
    expect(sent).toHaveLength(1);
    const m = sent[0];
    expect(m).toMatchObject({ from: "ledger@example.com", to: "me@example.com", subject: `Ledger Book：每週備份 ${MON}` });
    expect(m.attachments!.map((a) => [a.filename, a.type, a.disposition])).toEqual([[`ledger-backup-${MON}.sql.gz`, "application/gzip", "attachment"]]);
    expect(bytes(m.attachments![0].content)).toEqual(new Uint8Array(gz));
    expect(m.text).toContain(`backups/daily/${MON}.sql.gz`);
    expect(m.text).toContain(SHA);
    expect(m.text).toContain("wrangler d1 execute");
    expect(m.text + m.html).not.toContain("Example Coffee");
  });

  it("週中第一次寄時，附這週最新的那一份", async () => {
    const { sent, E } = mailer();
    await backup(MON, await gzip("monday"));
    const tue = await backup("2026-03-17");
    await backup("2026-03-19", await gzip("not yet made: a date after today")); // never happens; must not be picked
    expect(await sendBackupEmail(E, "2026-03-18")).toMatchObject({ sent: true, week: MON, backup_date: "2026-03-17" });
    expect(bytes(sent[0].attachments![0].content)).toEqual(new Uint8Array(tue));
  });

  it("同一週只寄一次（排程重跑也一樣）；下一週再寄", async () => {
    const { sent, E } = mailer();
    await backup(MON);
    expect((await run(E, MON)).stats).toMatchObject({ sent: true });
    expect((await run(E, MON)).stats).toMatchObject({ sent: false, reason: "already_sent_this_week", week: MON });
    await backup("2026-03-18");
    expect((await run(E, "2026-03-18")).stats).toMatchObject({ sent: false, reason: "already_sent_this_week" });
    expect((await run(E, "2026-03-22")).stats).toMatchObject({ sent: false, reason: "already_sent_this_week" }); // Sunday: same week
    await backup("2026-03-23");
    expect((await run(E, "2026-03-23")).stats).toMatchObject({ sent: true, week: "2026-03-23", backup_date: "2026-03-23" });
    expect(backupMails(sent).map((m) => m.subject)).toEqual([`Ledger Book：每週備份 ${MON}`, "Ledger Book：每週備份 2026-03-23"]);
  });

  it("這週還沒有成功的備份就先不寄，有了再寄", async () => {
    const { sent, E } = mailer();
    await backup("2026-03-15"); // last week's only
    expect((await run(E, MON)).stats).toMatchObject({ sent: false, reason: "no_backup", week: MON });
    await backup("2026-03-17");
    expect((await run(E, "2026-03-17")).stats).toMatchObject({ sent: true, backup_date: "2026-03-17" });
    expect((await run(E, "2026-03-18")).stats).toMatchObject({ sent: false, reason: "already_sent_this_week" });
    expect(sent).toHaveLength(1);
  });

  it("備份檔超過附件上限時改寄一封說明，不附檔案", async () => {
    const { sent, E } = mailer();
    const gz = await backup(MON);
    const r = await sendBackupEmail(E, MON, gz.byteLength - 1);
    expect(r).toMatchObject({ sent: true, attached: false, size_bytes: gz.byteLength, backup_date: MON });
    const m = sent[0];
    expect(m.attachments).toBeUndefined();
    expect(m.subject).toBe(`Ledger Book：每週備份 ${MON}（檔案太大，沒有附上）`);
    expect(m.text).toContain(`backups/daily/${MON}.sql.gz`);
    expect(m.text).toContain(`${gz.byteLength} bytes`);
    expect(m.text).toContain(SHA);
    expect(m.text).toContain("超過寄信的附件上限");
    // Exactly at the limit still goes as an attachment.
    expect(await sendBackupEmail(E, "2026-03-17", gz.byteLength)).toMatchObject({ sent: true, attached: true });
  });

  it("附件上限留了 base64 的空間：編碼後仍在 Cloudflare Email Service 的 25 MiB 以內", () => {
    // base64 turns every 3 bytes into 4 characters, plus a line break every 76.
    const encoded = Math.ceil(BACKUP_ATTACHMENT_MAX_BYTES / 3) * 4 * (78 / 76);
    expect(encoded).toBeLessThan(25 * 1024 * 1024 - 1024 * 1024); // 1 MiB left for the text, HTML and headers
  });

  it("沒設定寄信時什麼都不做，也不算失敗；設定頁關掉時不寄", async () => {
    await backup(MON);
    expect(await run(env, MON)).toMatchObject({ ok: true, stats: { sent: false, reason: "not_configured" } });
    expect(await openAlerts(db())).toEqual([]);
    const { sent, E } = mailer();
    await setSetting(db(), "backup_email", false);
    expect((await run(E, MON)).stats).toMatchObject({ sent: false, reason: "off" });
    expect(sent).toHaveLength(0);
  });

  it("staging 沒有設定備份時不寄，回報 staging 不備份，不算失敗也不警示", async () => {
    const { sent, E } = mailer(staging);
    expect(await run(E, MON)).toMatchObject({ ok: true, stats: { sent: false, reason: "staging_no_backup", week: MON } });
    expect(await openAlerts(db())).toEqual([]);
    expect(sent).toHaveLength(0);
    // With CF_API_TOKEN, staging mails its backup like production, or says there is none when it failed
    expect((await run(envWith(E, backups, { CF_ACCOUNT_ID: "" }), MON)).stats).toMatchObject({ sent: false, reason: "no_backup" });
    await backup(MON);
    expect((await run(envWith(E, backups), MON)).stats).toMatchObject({ sent: true, backup_date: MON });
  });

  it("寄信失敗記成工作失敗並發注意警示，同一週隔天會再試", async () => {
    const { sent, E } = mailer();
    await backup(MON);
    expect(await run(envWith(brokenMail), MON)).toMatchObject({ ok: false, error: "E_SENDER_NOT_VERIFIED" });
    expect((await openAlerts(db())).map((a) => [a.ref, a.severity, a.message])).toEqual([["backup_email", "warning", "每週備份信執行失敗：E_SENDER_NOT_VERIFIED"]]);
    expect((await run(E, "2026-03-17")).stats).toMatchObject({ sent: true, backup_date: MON });
    expect(await openAlerts(db())).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it("每日排程：備份成功後寄出當天的備份，同一週跑兩次只寄一封", async () => {
    const { sent, E } = mailer(backups);
    await setSetting(db(), "email_mode", "off");
    const f = (async (input: RequestInfo | URL) => {
      const url = urlOf(input);
      if (url.includes("/d1/database/dbid/export")) return Response.json({ success: true, result: { status: "complete", result: { signed_url: "https://dump.example/x.sql" } } });
      if (url === "https://dump.example/x.sql") return new Response(SQL);
      return Response.json({ accounts: [] });
    }) as typeof fetch;
    const deps = { fetch: f, classifier: async () => ({ model: "m", results: [] }) };
    await runDaily(E, deps);
    await runDaily(E, deps);
    const today = bizDate();
    expect(backupMails(sent).map((m) => m.subject)).toEqual([`Ledger Book：每週備份 ${today}`]);
    const unzipped = await new Response(new Blob([bytes(backupMails(sent)[0].attachments![0].content)]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
    expect(unzipped).toBe(SQL);
    expect(await count("sync_runs WHERE job = 'backup_email' AND status = 'ok'")).toBe(2);
  });
});
