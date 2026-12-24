import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { runDaily } from "../src/jobs";
import { memoryMercury } from "../src/sync/mercury-source";
import { upsertSourceTxn } from "../src/ledger/write";
import { conditionHolds } from "../src/alerts";
import { addCustomDeadline } from "../src/deadlines";

import { addDays, bizDate } from "../src/lib/util";
import { buildStatus, sendStatusEmail, shouldSend } from "../src/status-email";
import { brokenMail, envWith, mailer } from "./env";
import { count, db, fakeAi, freshDb, html, post, setSetting, src } from "./helpers";

beforeEach(freshDb);

const MONDAY = "2026-03-16";
const TUESDAY = "2026-03-17";

describe("要不要寄", () => {
  it("預設有事才寄，週一一定寄；每天寄；關閉就不寄", () => {
    expect(shouldSend("attention", false, TUESDAY)).toBe(false);
    expect(shouldSend("attention", true, TUESDAY)).toBe(true);
    expect(shouldSend("attention", false, MONDAY)).toBe(true);
    expect(shouldSend("daily", false, TUESDAY)).toBe(true);
    expect(shouldSend("off", true, MONDAY)).toBe(false);
  });
});

describe("信件內容", () => {
  it("列出警示、近期期限、本月數字和系統狀態；HTML 有跳脫", async () => {
    await conditionHolds(db(), "balance_mismatch", "chk", "餘額不一致 <b>Checking</b>");
    await conditionHolds(db(), "setup_formation_date", null, "到設定頁填公司成立日");
    await addCustomDeadline(db(), { title: "註冊代理人續約", due_date: addDays(TUESDAY, 10), note: null, repeat_months: 0 }, TUESDAY);
    await upsertSourceTxn(db(), src({ date: "2026-03-10", amount_cents: -4900 }));
    const c = await buildStatus(env, TUESDAY, "https://ledger.example.com/");
    expect(c.attention).toBe(true);
    expect(c.subject).toBe("Ledger Book：2 件要處理（2026-03-17）");
    expect(c.text).toContain("【錯誤】餘額不一致 <b>Checking</b>");
    expect(c.text).toContain("【注意】註冊代理人續約：到期日 2026-03-27，快到了。");
    expect(c.text).toContain("【提醒】到設定頁填公司成立日");
    expect(c.text).toContain("註冊代理人續約（還有 10 天）");
    expect(c.text).toContain("待確認 1 筆");
    expect(c.text).toContain("打開帳本：https://ledger.example.com/");
    expect(c.html).toContain("&lt;b&gt;Checking&lt;/b&gt;");
    expect(c.html).not.toContain("<b>Checking");
  });

  it("只有 info 警示不算有事", async () => {
    await conditionHolds(db(), "setup_formation_date", null, "提醒");
    const c = await buildStatus(env, TUESDAY);
    expect(c.attention).toBe(false);
    expect(c.subject).toBe("Ledger Book：一切正常（2026-03-17）");
  });
});

describe("寄送", () => {
  it("沒設定就不寄；有設定時依模式寄", async () => {
    expect(await sendStatusEmail(env, TUESDAY)).toMatchObject({ sent: false, reason: "not_configured" });
    const { sent, E } = mailer();
    expect(await sendStatusEmail(E, TUESDAY)).toMatchObject({ sent: false, reason: "nothing_to_report" });
    expect(await sendStatusEmail(E, MONDAY)).toMatchObject({ sent: true });
    expect(sent[0]).toMatchObject({ from: "ledger@example.com", to: "me@example.com", subject: "Ledger Book：一切正常（2026-03-16）" });
    await setSetting(db(), "email_mode", "off");
    expect(await sendStatusEmail(E, MONDAY)).toMatchObject({ sent: false, reason: "off" });
    expect(await sendStatusEmail(E, MONDAY, true)).toMatchObject({ sent: true }); // 測試信不看設定
  });

  it("每日排程：同一天只寄一次；寄信失敗記成工作失敗", async () => {
    const { sent, E } = mailer();
    await setSetting(db(), "email_mode", "daily");
    const f = (async () => Response.json({ accounts: [] })) as typeof fetch;
    const deps = { fetch: f, mercury: memoryMercury(), ai: fakeAi({ classifier: async () => ({ model: "m", results: [] }) }) };
    await runDaily(E, deps);
    await runDaily(E, deps);
    expect(sent).toHaveLength(1);
    expect(await count("sync_runs WHERE job = 'status_email' AND status = 'ok'")).toBe(2);

    await db().prepare("DELETE FROM sync_runs WHERE job = 'status_email'").run();
    await runDaily(envWith(brokenMail), deps);
    expect(await count("alerts WHERE kind = 'job_failed' AND ref = 'status_email' AND resolved_at IS NULL")).toBe(1);
  });
});

describe("設定頁", () => {
  it("可以選寄信模式、寄測試信；失敗時顯示原因", async () => {
    const { sent, E } = mailer();
    expect((await post("/settings", { large_amount: "5000", confidence_threshold: "0.85", ai_trust_min_confirmed: "2", email_mode: "daily" }, { env: E })).status).toBe(303);
    const page = await html("/settings", { env: E });
    expect(page).toContain("寄給 me@example.com");
    expect(page).toMatch(/<option value="daily" selected/);
    expect(await (await post("/settings/test-email", {}, { env: E })).text()).toContain("已寄出");
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain(bizDate());

    expect(await (await post("/settings/test-email", {}, { env: envWith(brokenMail) })).text()).toContain("E_SENDER_NOT_VERIFIED");
    expect(await (await post("/settings/test-email")).text()).toContain("還沒設定寄信");
  });
});
