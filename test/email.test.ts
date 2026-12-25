import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { emailConfigured, mailResultText, ownerMailer, renderEmail, siteLink } from "../src/email";
import { inLang } from "../src/i18n";
import { envWith, mailer } from "./env";

describe("寄信給主人", () => {
  it("binding、寄件人、收件人缺一個就算沒設定", () => {
    const { E } = mailer();
    expect(emailConfigured(E)).toBe(true);
    expect(ownerMailer(env)).toBeNull();
    expect(emailConfigured(envWith(E, { STATUS_EMAIL_FROM: "" }))).toBe(false);
    expect(emailConfigured(envWith(E, { STATUS_EMAIL_TO: undefined }))).toBe(false);
    expect(emailConfigured(envWith(E, { EMAIL: undefined }))).toBe(false);
  });

  it("寄出時帶上寄件人和收件人；有附件才帶附件", async () => {
    const { E, sent } = mailer();
    const send = ownerMailer(E)!;
    await send({ subject: "s", text: "t", html: "<p>h</p>" });
    await send({ subject: "a", text: "t", html: "h", attachments: [{ filename: "x.csv", content: "a,b" }] });
    expect(sent[0]).toEqual({ from: "ledger@example.com", to: "me@example.com", subject: "s", text: "t", html: "<p>h</p>" });
    expect(sent[1].attachments).toEqual([{ disposition: "attachment", filename: "x.csv", type: "text/csv", content: "a,b" }]);
  });

  // The send_email binding reads a string attachment as base64, so a CSV's text has to be sent encoded.
  it("文字附件用 UTF-8 的 base64 送出，中文和 BOM 不會壞", async () => {
    const raw: { attachments?: { content: unknown }[] }[] = [];
    const E = envWith(mailer().E, { EMAIL: { send: async (m: (typeof raw)[number]) => (raw.push(m), { messageId: "m1" }) } as unknown as SendEmail });
    const csv = "\uFEFF對象,金額\r\nAcme Example,12.34\r\n";
    await ownerMailer(E)!({ subject: "a", text: "t", html: "h", attachments: [{ filename: "x.csv", content: csv }] });
    const sent = raw[0].attachments![0].content as string;
    expect(sent).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(atob(sent), (ch) => ch.charCodeAt(0)))).toBe(csv);
  });

  it("a link to a page has one slash after the site's address, however many that ends with", () => {
    for (const site of ["https://ledger.example.com", "https://ledger.example.com/", "https://ledger.example.com//"]) expect(siteLink(site, "/deadlines"), site).toBe("https://ledger.example.com/deadlines");
    expect(siteLink(undefined, "/deadlines")).toBe("");
  });

  it("a mail says which language it is in: the same character is drawn differently in Chinese and in Japanese", () => {
    const html = () => renderEmail([{ title: "T", lines: ["L"] }]).html;
    expect(html()).toMatch(/^<div lang="zh-Hant" /);
    expect(inLang("ja", html)).toMatch(/^<div lang="ja" /);
  });

  it("寄送結果的說法", () => {
    expect(mailResultText({ sent: true, reason: "sent", subject: "Acme：一切正常" })).toBe("已寄出：Acme：一切正常");
    expect(mailResultText({ sent: false, reason: "not_configured" })).toBe("沒有寄出：還沒設定寄信");
    expect(mailResultText({ sent: false, reason: "not_locked" })).toBe("沒有寄出：這個月還沒關帳");
    expect(mailResultText({ sent: false, reason: "already_sent_today" })).toBe("沒有寄出：今天已經寄過了");
    expect(mailResultText({ sent: false, reason: "already_sent_this_week" })).toBe("沒有寄出：這週已經寄過了");
    expect(mailResultText({ sent: false, reason: "no_backup" })).toBe("沒有寄出：這週還沒有成功的備份");
  });
});
