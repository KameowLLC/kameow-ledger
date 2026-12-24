import { env, introspectWorkflow } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { app } from "../src/app";
import { verifyAccess } from "../src/auth";
import { getTxn, updateTxnByUser, upsertSourceTxn } from "../src/ledger/write";
import { auditHistory, changeLines } from "../src/lib/audit";
import { addDays, bizDate, csvCell, fmtDollars, fmtMoney, monthEnd, normalizeDay, normPayee, parseDollars, ulid } from "../src/lib/util";
import { conditionHolds } from "../src/alerts";
import { checkClose } from "../src/ledger/periods";
import { startSync } from "../src/sync-workflow";
import { envWith, mercuryWebhook, noSignIn, sandbox, signIn, staging } from "./env";
import { bankReports, categorise, count, db, fakeWorkflow, freshDb, get, html, jobRun, lock, one, post, scripted, sendMessage, src, syncRequest } from "./helpers";

beforeEach(freshDb);


describe("登入", () => {
  it("沒有設定 Access、沒有憑證、憑證亂填都回 403", async () => {
    expect((await get("/", { auth: true })).status).toBe(403);
    const configured = envWith(signIn);
    expect((await get("/transactions", { auth: true, env: configured })).status).toBe(403);
    const bad = await app.request("http://localhost/", { headers: { "Cf-Access-Jwt-Assertion": "not.a.jwt" } }, configured);
    expect(bad.status).toBe(403);
  });

  it("驗證失敗時講清楚原因：AUD 不符、網域不符、過期；全部正確才放行", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
    const E = envWith(signIn, { ACCESS_AUD: "aud-right" });
    const sign = (aud: string, iss = "https://team.cloudflareaccess.com", exp = "1h") =>
      new SignJWT({ email: "me@example.com" }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setAudience(aud).setIssuer(iss).setIssuedAt().setExpirationTime(exp).sign(privateKey);
    const check = async (token: string) => verifyAccess(new Request("https://x/", { headers: { "Cf-Access-Jwt-Assertion": token } }), E, keys);

    expect(await check(await sign("aud-right"))).toEqual({ ok: true, email: "me@example.com" });
    const aud = await check(await sign("aud-other"));
    expect(aud.ok).toBe(false);
    if (!aud.ok) expect(aud.reason).toContain("憑證是 aud-other，設定是 aud-right");
    const iss = await check(await sign("aud-right", "https://other.cloudflareaccess.com"));
    if (!iss.ok) expect(iss.reason).toContain("簽發者是 https://other.cloudflareaccess.com");
    else expect.unreachable();
    const old = await check(await sign("aud-right", undefined, "-1m"));
    if (!old.ok) expect(old.reason).toContain("已過期");
    else expect.unreachable();
  });

  it("DEV_NO_AUTH 只在 localhost 有效", async () => {
    expect((await app.request("https://ledger.example.com/", {}, envWith(noSignIn))).status).toBe(403);
    expect((await get("/")).status).toBe(200);
  });

  it("會改資料的請求要檢查來源", async () => {
    expect((await post("/settings", {}, { headers: { Origin: undefined } })).status).toBe(403);
    expect((await post("/settings", {}, { headers: { Origin: "https://evil.example" } })).status).toBe(403);
  });

  it("every route the site registers is behind the middleware: refused without Access, and a write refused from another origin; only the Mercury and Stripe webhooks skip Access", async () => {
    const routes = app.routes.filter((r) => r.method !== "ALL").map((r) => ({ method: r.method, path: r.path, url: `http://localhost${r.path.replace(/:\w+/g, "x")}` }));
    // A list that lost its routes would make the loops below pass without testing anything.
    expect(routes.length).toBeGreaterThanOrEqual(60);
    const configured = envWith(signIn);
    const open: string[] = [];
    for (const r of routes) {
      const res = await app.request(r.url, { method: r.method, headers: { Origin: "http://localhost" } }, configured);
      if (res.status !== 403) open.push(`${r.method} ${r.path}`);
    }
    expect(open).toEqual(["POST /webhooks/mercury", "POST /webhooks/stripe/:account"]);
    for (const r of routes.filter((x) => x.method !== "GET" && !x.path.startsWith("/webhooks/"))) {
      const res = await app.request(r.url, { method: r.method, headers: { Origin: "https://evil.example" } }, envWith(noSignIn));
      expect(`${r.method} ${r.path} ${res.status} ${await res.text()}`).toBe(`${r.method} ${r.path} 403 403：來源不符`);
    }
  });
});

describe("頁面", () => {
  it("每一頁在空資料庫和有資料時都能開", async () => {
    const paths = ["/", "/transactions", "/review", "/reports", "/reports?preset=last_month", "/rules", "/periods", "/deadlines", "/settings", "/reconciliation", "/accounts"];
    for (const p of paths) expect((await get(p)).status, p).toBe(200);
    const a = await upsertSourceTxn(db(), src({ payee_raw: "<script>alert(1)</script>" }));
    await upsertSourceTxn(db(), src({ status: "pending" }));
    await lock("2026-01");
    for (const p of [...paths, `/transactions/${a.id}`, "/transactions?q=script&direction=out&status=all&from=2026-01-01"]) {
      const res = await get(p);
      expect(res.status, p).toBe(200);
      expect(await res.text()).not.toContain("<script>alert(1)");
    }
    expect((await get("/")).headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect((await get("/transactions/nope")).status).toBe(404);
  });

  it("a form's label names its control by id: no label wraps a list, each label's id is on its page, and no id repeats, even where a form shows more than once", async () => {
    // Forms that repeat on one page: a 規則's edit dialog, a 待確認 card's 請 AI 重新分類, a 會計科目's edit form, an AI 提案 card
    for (const payee_value of ["example one", "example two"]) await post("/rules", { payee_type: "contains", payee_value, category_code: "6200", priority: "100" });
    const open = await upsertSourceTxn(db(), src({ payee_raw: "Example Open" }));
    await upsertSourceTxn(db(), src({ payee_raw: "Example Waiting" }));
    const closed = await upsertSourceTxn(db(), src({ date: "2026-01-10", payee_raw: "Example Closed" }));
    await categorise(closed.id, "6200");
    await lock("2026-01");
    // An answer with two 股東代墊 提案 and two 改分類 提案 (an edit and a 調整), made the way the AI makes them
    const owner = (payee: string): [string, unknown] => ["propose_owner_paid_expense", { txn_date: "2026-03-05", amount_cents: 4200, payee, category_code: "6200" }];
    const change = (txn_id: string): [string, unknown] => ["propose_category_change", { txn_id, category_code: "6210", reason: "x" }];
    const { agent } = scripted({ steps: [owner("Example Paper Co"), owner("Example Ink Co"), change(open.id), change(closed.id)] });
    const { conversationId: c1, turn } = await sendMessage(db(), env.BUCKET, agent, { text: "x", files: [] }, bizDate());
    expect(turn.proposals.map((p) => p.label)).toEqual(["P1", "P2", "P3", "P4"]);

    const paths = ["/", "/command", `/command/${c1}`, "/transactions", "/transactions?new=1", `/transactions/${open.id}`, `/transactions/${closed.id}`, "/review", "/reports", "/reconciliation", "/periods", "/deadlines?new=1", "/categories", "/rules", "/accounts", "/settings", "/activity"];
    for (const p of paths) {
      const page = await html(p);
      const ids = [...page.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
      expect(ids.filter((id, i) => ids.indexOf(id) !== i), `${p}: an id used twice`).toEqual([]);
      for (const [, id] of page.matchAll(/<label[^>]*\sfor="([^"]+)"/g)) expect(ids, `${p}: a label for ${id}`).toContain(id);
      // A label around a select would take the chosen option's text into its name
      expect(page.match(/<label(?:(?!<\/label>)[\s\S])*?<select/g), `${p}: a label around a list`).toBeNull();
    }
    // The pages above did show the forms that repeat
    expect((await html(`/command/${c1}`)).match(/hx-post="\/command\/proposals\/[^"]+\/confirm"/g)).toHaveLength(4);
    expect(await html("/rules")).toContain(`data-open="dlg-rule-`);
    expect((await html("/review")).match(/data-open="ai-/g)).toHaveLength(2);
  });

  it("總覽的對帳警示連到對帳頁；對帳頁上同一筆警示不連回自己", async () => {
    await conditionHolds(db(), "balance_mismatch", "chk", "Checking 餘額不一致");
    const overview = await html("/");
    expect(overview).toContain("Checking 餘額不一致");
    expect(overview).toContain('<a href="/reconciliation">查看對帳</a>');
    const recon = await html("/reconciliation");
    expect(recon).toContain("Checking 餘額不一致");
    expect(recon).not.toContain("查看對帳");
  });

  it("待確認頁可以依時間或信心度排序；沒有信心度的（非 AI）排在最後；依時間排時 AI 沒把握的在前", async () => {
    const mk = async (date: string, conf: number | null) => {
      const t = await upsertSourceTxn(db(), src({ date, source_ts: `${date}T18:00:00Z` }));
      if (conf != null) await categorise(t.id, "6200", { review: "needs_review", confidence: conf });
      return t.id;
    };
    const a = await mk("2026-03-01", 0.9);
    const b = await mk("2026-03-02", null);
    const d = await mk("2026-03-03", 0.4);
    const order = async (q: string) => [...(await (await get(`/review${q}`)).text()).matchAll(/id="r-([^"]+)"/g)].map((m) => m[1]);
    expect(await order("")).toEqual([d, b, a]);
    expect(await order("?sort=old")).toEqual([d, a, b]); // d is below the 信心度門檻 (0.85)
    expect(await order("?sort=low")).toEqual([d, a, b]);
    expect(await order("?sort=high")).toEqual([a, d, b]);
    expect(await order("?sort=nope")).toEqual([d, b, a]);
    const page = await (await get("/review?sort=low")).text();
    expect(page).toMatch(/<a href="\/review\?sort=low" class="on" aria-current="page">信心度低的在前<\/a>/);
  });

  it("待確認頁有「請 AI 重新分類」；沒有 API key 時回錯誤訊息而不是掛掉", async () => {
    const a = await upsertSourceTxn(db(), src());
    const page = await (await get("/review")).text();
    expect(page).toContain(`/transactions/${a.id}/reclassify`);
    const res = await post(`/transactions/${a.id}/reclassify`, { hint: "x" });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("ANTHROPIC_API_KEY");
    const detail = await (await get(`/transactions/${a.id}`)).text();
    expect(detail).toContain(`data-open="ai-${a.id}"`);
    expect(detail).toContain('name="from" value="detail"');
    // 待確認頁：按鈕在確認旁邊，視窗成功時換掉這張卡片
    expect(page).toContain(`data-open="ai-${a.id}"`);
    expect(page).toContain(`hx-target="#r-${a.id}"`);
  });

  it("a 交易's 待確認 chip leads to its card, first on the page: past the 100 the page shows, it would not be there", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 101; i++) ids.push((await upsertSourceTxn(db(), src({ date: "2026-03-01", source_ts: `2026-03-01T18:00:${String(i % 60).padStart(2, "0")}Z` }))).id);
    const cards = async (path: string) => [...(await html(path)).matchAll(/id="r-([^"]+)"/g)].map((m) => m[1]);
    const shown = await cards("/review");
    expect(shown).toHaveLength(100);
    const [missing] = ids.filter((id) => !shown.includes(id));
    const chip = (await html(`/transactions?page=3`)).match(new RegExp(`href="(/review[^"]*${missing})"`))?.[1];
    expect(chip).toBeDefined();
    const after = await cards(chip!.replaceAll("&amp;", "&"));
    expect(after).toHaveLength(100);
    expect(after[0]).toBe(missing);
  });

  it("交易明細列出銀行資料：AI 會看的欄位標出來，另外有時間、狀態、Mercury 連結和相關交易", async () => {
    const rebate = await upsertSourceTxn(db(), src({ external_id: "rebate-1", payee_raw: "Intl. Transaction Fee Rebate", amount_cents: 20 }));
    const a = await upsertSourceTxn(db(), src({ raw_json: JSON.stringify({
      kind: "cardInternationalTransactionFee", status: "sent", createdAt: "2026-11-11T16:03:19Z", postedAt: "0001-01-01T00:00:00Z",
      counterpartyName: "Intl. Transaction Fee", details: { accountNumber: "123456789" },
      dashboardLink: "https://sandbox.mercury.com/transactions/abc", attachments: [{ fileName: "front-of-check", url: "https://s3.example/x" }],
      relatedTransactions: [{ id: "rebate-1", relationKind: "FeeRebate" }],
    }) }));
    const html = await (await get(`/transactions/${a.id}`)).text();
    for (const s of ["銀行資料", "cardInternationalTransactionFee", "已完成", "2026-11-11 09:03", "front-of-check", "https://sandbox.mercury.com/transactions/abc", `/transactions/${rebate.id}`, "FeeRebate", "公司銀行存款帳戶"]) expect(html).toContain(s);
    expect(html).not.toContain("123456789");
    expect(html).not.toContain("0001-01-01");
    expect(html).not.toContain("s3.example");
  });

  it("Mercury 連結只接受 mercury.com 的網址", async () => {
    const a = await upsertSourceTxn(db(), src({ raw_json: JSON.stringify({ kind: "x", dashboardLink: "https://evil.example/mercury.com/" }) }));
    expect(await (await get(`/transactions/${a.id}`)).text()).not.toContain("evil.example");
  });

  it("新增都在頁首按鈕和彈出視窗：交易、規則、科目、提醒事項；舊的新增交易網址轉到交易頁並打開視窗", async () => {
    for (const [path, dlg] of [["/", "dlg-txn"], ["/transactions", "dlg-txn"], ["/rules", "dlg-rule"], ["/categories", "dlg-cat"], ["/deadlines", "dlg-deadline"]] as const) {
      const html = await (await get(path)).text();
      expect(html, path).toContain(`<dialog id="${dlg}"`);
      expect(html, path).toMatch(new RegExp(`class="ph-actions">.*data-open="${dlg}"`, "s"));
    }
    expect(await (await get("/rules")).text()).not.toContain("<h2>新增規則</h2>");
    expect(await (await get("/categories")).text()).not.toContain("<h2>新增科目</h2>");
    const old = await get("/transactions/new");
    expect(old.status).toBe(302);
    expect(old.headers.get("Location")).toBe("/transactions?new=1");
    const opened = await (await get("/transactions?new=1")).text();
    expect(opened).toContain('data-autoopen="1"');
    expect(opened).not.toContain("new=1&amp;"); // 分頁和匯出連結不帶 new=1
  });

  it("彈出視窗送出失敗時回錯誤訊息（顯示在視窗裡），成功時整頁跳轉", async () => {
    const bad = await post("/categories", { kind: "nope", code: "1" }, { headers: { "HX-Request": "true" } });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("類型不對");
  });

  it("規則可以編輯和刪除：改完重新套用到待確認的交易，已確認的不動", async () => {
    await post("/rules", { payee_type: "contains", payee_value: "github", category_code: "6200", priority: "100", auto_confirm: "1" });
    const rule = (await db().prepare("SELECT id FROM rules").first<{ id: string }>())!;
    const page = await (await get("/rules")).text();
    expect(page).toContain(`data-open="dlg-rule-${rule.id}"`);
    expect(page).toContain('value="GITHUB"'); // 編輯視窗帶入目前的值
    expect(page).toContain(`formaction="/rules/${rule.id}/delete"`);

    const confirmed = await upsertSourceTxn(db(), src({ payee_raw: "Slack" }));
    await updateTxnByUser(db(), confirmed.id, { category_code: "6200" });
    const pending = await upsertSourceTxn(db(), src({ payee_raw: "Slack" }));
    const res = await post(`/rules/${rule.id}`, { payee_type: "equals", payee_value: "slack", category_code: "6210", priority: "50", amount_min: "1", amount_max: "100" });
    expect(res.status).toBe(303);
    expect(await db().prepare("SELECT payee_value, payee_type, category_code, priority, amount_min_cents, amount_max_cents, auto_confirm FROM rules WHERE id = ?").bind(rule.id).first())
      .toEqual({ payee_value: "SLACK", payee_type: "equals", category_code: "6210", priority: 50, amount_min_cents: 100, amount_max_cents: 10000, auto_confirm: 0 });
    expect((await getTxn(db(), pending.id))!.category_code).toBe("6210");
    expect((await getTxn(db(), confirmed.id))!.category_code).toBe("6200");

    expect((await post(`/rules/${rule.id}`, { payee_type: "equals", payee_value: "x", category_code: "6210", amount_min: "10", amount_max: "1" })).status).toBe(400);
    expect((await post(`/rules/nope`, { payee_type: "equals", payee_value: "x", category_code: "6210" })).status).toBe(404);

    expect((await post(`/rules/${rule.id}/delete`, {})).status).toBe(303);
    expect(await count("rules")).toBe(0);
    expect((await getTxn(db(), pending.id))!.category_code).toBe("6210"); // 刪規則不改已經分好的交易
    expect((await post(`/rules/${rule.id}/delete`, {})).status).toBe(404);
  });

  it("規則可以同時設多個條件，選單列出帳上出現過的 GL code、交易類型、Mercury 對象和卡片；沒有條件回 400", async () => {
    const raw = (gl: string, card: string | null = null) => JSON.stringify({ kind: "debitCardTransaction", cardId: card, counterpartyId: "cp-gh", counterpartyName: "GitHub", glAllocations: [{ glCodeName: gl, amount: 1 }] });
    const a = await upsertSourceTxn(db(), src({ raw_json: raw("6200 - Software", "card-aaaa-1111") }));
    const b = await upsertSourceTxn(db(), src({ raw_json: raw("6200 - Software") }));
    const page = await (await get("/rules")).text();
    for (const x of ["6200 - Software（2 筆）", "debitCardTransaction（2 筆）", "GitHub（2 筆）", "Checking・卡片 …1111（1 筆）", "GL code 對照"]) expect(page, x).toContain(x);
    expect((await post("/rules", { category_code: "6200", priority: "100" })).status).toBe(400);
    expect((await post("/rules", { payee_type: "contains", payee_value: "", direction: "out", category_code: "6200" })).status).toBe(400);
    // GitHub 而且用這張卡 → 6210；同一個對象沒用這張卡的不套用
    expect((await post("/rules", { payee_type: "contains", payee_value: "git", card_id: "card-aaaa-1111", category_code: "6210", priority: "10", auto_confirm: "1" })).status).toBe(303);
    expect((await getTxn(db(), a.id))!.category_code).toBe("6210");
    expect((await getTxn(db(), b.id))!.category_code).toBe("9999");
    expect(await (await get("/rules")).text()).toContain("對象包含「GIT」</strong><span class=\"muted\">，且 </span><strong>卡片是「Checking・卡片 …1111」");
  });

  it("a 規則 reads whole on the page, in its delete confirmation and in 紀錄: 方向 and 金額範圍 are conditions like the others", async () => {
    const form = { payee_type: "equals", payee_value: "github", direction: "out", amount_max: "50", category_code: "6200", priority: "100" };
    await post("/rules", form);
    const rule = (await db().prepare("SELECT id FROM rules").first<{ id: string }>())!;
    const page = await (await get("/rules")).text();
    expect(page).toContain('<strong>對象等於「GITHUB」</strong><span class="muted">，且 </span><strong>方向是流出</strong><span class="muted">，且 </span><strong>金額不超過 $50.00</strong>');
    expect(page).toContain('data-confirm="確定刪除「對象等於「GITHUB」，且 方向是流出，且 金額不超過 $50.00」這條規則？已經分好的交易不會變。"');
    await post(`/rules/${rule.id}`, { ...form, amount_min: "10", amount_max: "60" });
    const [edit] = await auditHistory(db(), "rule", rule.id);
    expect(changeLines(edit)).toEqual(["金額下限：（空） → $10.00", "金額上限：$50.00 → $60.00"]);
  });

  it("GL code 對照：選科目就建立一條規則（排在一般規則後面、標成自動），改選更新同一條，選「不對照」停用", async () => {
    const raw = JSON.stringify({ kind: "outgoingPayment", generalLedgerCodeName: "500 - Office Supplies" });
    const t = await upsertSourceTxn(db(), src({ payee_raw: "Staples", raw_json: raw }));
    expect((await post("/rules/gl", { gl_code: "500 - Office Supplies", category_code: "6200" })).status).toBe(303);
    expect(await db().prepare("SELECT gl_code, priority, auto_confirm, category_code, payee_value FROM rules").first()).toEqual({ gl_code: "500 - Office Supplies", priority: 200, auto_confirm: 0, category_code: "6200", payee_value: null });
    expect(await getTxn(db(), t.id)).toMatchObject({ category_code: "6200", review_status: "auto" });
    const page = await (await get("/rules")).text();
    expect(page).toMatch(/name="gl_code" value="500 - Office Supplies"\/>.*?<option value="6200" selected/s);
    // The list and the 規則's edit form say it is the 對照, and what adding a condition does to it.
    expect(page).toContain("GL code 對照・標成自動");
    expect(page).toContain("加上其他條件就變成一般規則");
    await post("/rules/gl", { gl_code: "500 - Office Supplies", category_code: "6210" });
    expect(await count("rules")).toBe(1);
    expect(await count("rules WHERE category_code = '6210' AND active = 1")).toBe(1);
    await post("/rules/gl", { gl_code: "500 - Office Supplies", category_code: "" });
    expect(await count("rules WHERE active = 1")).toBe(0);
    expect((await post("/rules/gl", { gl_code: "", category_code: "6200" })).status).toBe(400);
    expect((await post("/rules/gl", { gl_code: "X", category_code: "0000" })).status).toBe(400);
    // 一般的對象規則優先於 GL code 對照
    await post("/rules/gl", { gl_code: "500 - Office Supplies", category_code: "6200" });
    const u = await upsertSourceTxn(db(), src({ payee_raw: "Staples", raw_json: raw }));
    await post("/rules", { payee_type: "equals", payee_value: "staples", category_code: "6210", priority: "100" });
    expect((await getTxn(db(), u.id))!.category_code).toBe("6210");
  });

  it("紀錄頁：排程、webhook、操作依時間排成一條，分頁籤可以篩選", async () => {
    // 操作：新增、停用、刪除規則；改設定；按立刻同步；解除警示
    await post("/rules", { payee_type: "contains", payee_value: "github", category_code: "6200", priority: "100" });
    const rule = (await db().prepare("SELECT id FROM rules").first<{ id: string }>())!;
    await post(`/rules/${rule.id}/active`, { active: "0" });
    await post(`/rules/${rule.id}/delete`, {});
    await post("/settings", { theme: "dark", company_name: "Example LLC", confidence_threshold: "0.85", ai_trust_min_confirmed: "2", formation_date: "", reminder_days: "30", email_mode: "attention", large_amount: "2000", owner_names: "" });
    await post("/settings", { theme: "dark", company_name: "Example LLC", confidence_threshold: "0.85", ai_trust_min_confirmed: "2", formation_date: "", reminder_days: "30", email_mode: "attention", large_amount: "2000", owner_names: "" }); // 沒變就不記
    await syncRequest("old", "2026-01-01T00:00:00Z", "done");
    const E = envWith({ SYNC: fakeWorkflow<{ id: string }>().binding }); // starts no background sync
    await post("/sync", {}, { env: E });
    await post("/sync", {}, { env: E }); // 已經在跑，不重複記
    await db().prepare("INSERT INTO alerts (id, kind, severity, message, created_at) VALUES ('al1', 'x', 'warning', '測試警示', '2026-01-01')").run();
    await post("/alerts/al1/resolve", {});
    const actions = (await db().prepare("SELECT entity || ':' || action AS k FROM audit_log ORDER BY at").all<{ k: string }>()).results.map((r) => r.k);
    expect(actions).toEqual(["rule:create", "rule:deactivate", "rule:delete", "settings:update", "system:sync", "alert:resolve"]);
    const [settings] = await auditHistory(db(), "settings", "settings");
    expect(changeLines(settings)).toEqual(["公司名稱：（空） → Example LLC", "外觀：跟著系統 → 深色", "大額門檻：$5,000.00 → $2,000.00"]);

    await db().prepare("INSERT INTO webhook_events (id, event_type, resource_id, outcome, received_at) VALUES ('w1', 'verify', NULL, '200 驗證請求', ?)").bind(new Date().toISOString()).run();
    await jobRun({ id: "r1", job: "mercury_sync", status: "ok", started: new Date().toISOString(), finished: new Date().toISOString(), stats: { inserted: 3 } });

    const all = await (await get("/activity")).text();
    for (const s of ["新增規則", "停用規則", "刪除規則", "修改設定", "按下立刻同步", "解除警示", "Mercury 同步", "驗證請求", "排程與同步"]) expect(all, s).toContain(s);
    // An operation's fields read as the audit module renders them (what each line says: test/audit.test.ts).
    for (const line of changeLines(settings)) expect(all, line).toContain(line);
    const ops = await (await get("/activity?tab=ops")).text();
    expect(ops).toContain("新增規則");
    expect(ops).not.toContain("驗證請求");
    const hooks = await (await get("/activity?tab=webhook")).text();
    expect(hooks).toContain("驗證請求");
    expect(hooks).not.toContain("新增規則");
    expect((await get("/activity?tab=nope&page=-5")).status).toBe(200);
    // 側邊欄在設定下面
    expect(all).toMatch(/href="\/settings".*href="\/activity"/s);
    // 總覽的 webhook 狀態不把驗證請求算成事件
    const dash = await (await get("/", { env: envWith(mercuryWebhook) })).text();
    expect(dash).toContain("已啟用，最近 7 天沒有事件");
  });

  it("紀錄 pages by 100, newest first: page 2 shows the rows after page 1, and a page number out of range still opens", async () => {
    // 105 scheduled jobs one minute apart, each named by its error text: run-105 is the newest.
    const name = (n: number) => `run-${String(n).padStart(3, "0")}`;
    const insert = db().prepare("INSERT INTO sync_runs (id, job, started_at, status, error) VALUES (?, 'mercury_sync', ?, 'failed', ?)");
    await db().batch(Array.from({ length: 105 }, (_, i) => insert.bind(`r${i + 1}`, new Date(Date.UTC(2026, 0, 1, 0, i + 1)).toISOString(), name(i + 1))));
    const shown = (page: string) => [...page.matchAll(/run-\d{3}/g)].map((m) => m[0]);
    const names = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => name(from - i));

    const first = await html("/activity?tab=jobs");
    expect(shown(first)).toEqual(names(105, 6));
    expect(first).toContain("第 1 頁");
    expect(first).toContain('href="/activity?tab=jobs&amp;page=2"');
    expect(first).not.toContain("較新");

    const second = await html("/activity?tab=jobs&page=2");
    expect(shown(second)).toEqual(names(5, 1));
    expect(second).toContain("第 2 頁");
    expect(second).toContain('href="/activity?tab=jobs"');
    expect(second).not.toContain("較舊");
    // 全部 pages the same rows the same way when nothing else is recorded.
    expect(shown(await html("/activity?page=2"))).toEqual(names(5, 1));

    // A page number below 1 or not a number is page 1; one past 1000 is page 1000, which is empty here.
    for (const p of ["-5", "0", "abc"]) expect(shown(await html(`/activity?tab=jobs&page=${p}`)), p).toEqual(names(105, 6));
    const far = await get("/activity?tab=jobs&page=5000");
    expect(far.status).toBe(200);
    const farText = await far.text();
    expect(farText).toContain("第 1000 頁");
    expect(farText).toContain("還沒有紀錄。");
    expect(shown(farText)).toEqual([]);
  });

  it("the 交易 page's 修改紀錄 reads like 紀錄, not as the stored JSON", async () => {
    const t = await upsertSourceTxn(db(), src({ payee_raw: "Example Supplies" }));
    expect((await post(`/transactions/${t.id}/edit`, { category_code: "6200", note: "Office chair" })).status).toBe(303);
    // Filing it under a 會計科目 from the 交易 page confirms it, so the entry is a confirm.
    const edit = (await auditHistory(db(), "transaction", t.id)).find((h) => h.action === "confirm")!;
    const lines = changeLines(edit);
    expect(lines).toContain("備註：（空） → Office chair");
    const detail = await (await get(`/transactions/${t.id}`)).text();
    const ops = await (await get("/activity?tab=ops")).text();
    for (const line of lines) {
      expect(detail, line).toContain(line);
      expect(ops, line).toContain(line);
    }
    const history = detail.slice(detail.indexOf("<h2>修改紀錄</h2>"));
    expect(history).not.toContain("&quot;category_code&quot;");
    expect(history).not.toContain('{"category_code"');
  });

  it("htmx 送出的表單被轉址時，改成 HX-Redirect", async () => {
    const res = await post("/rules", { payee_type: "contains", payee_value: "x", category_code: "6200", priority: "100" }, { headers: { "HX-Request": "true" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("HX-Redirect")).toBe("/rules");
  });

  it("立刻同步交給背景跑：回傳進度區塊並定時更新，跑完顯示結果；離開頁面再回來還看得到", async () => {
    const wf = await introspectWorkflow(env.SYNC);
    try {
      const html = await (await post("/sync", {})).text();
      const id = html.match(/hx-get="\/sync\/([0-9A-Z]+)"/)?.[1];
      expect(id).toBeTruthy();
      expect(html).toContain("可以離開這一頁");
      // 重新打開總覽：還在跑就直接顯示進度
      await db().prepare("UPDATE sync_requests SET round = 1, accounts = 2, pending_accounts = 1, inserted = 7").run();
      const home = await (await get("/")).text();
      expect(home).toContain(`hx-get="/sync/${id}"`);
      expect(home).toContain("匯入中，1 / 2 個帳戶完成・新增 7 筆");
      const [inst] = await wf.get();
      await inst.waitForStatus("complete");
      const done = await (await get(`/sync/${id}`)).text();
      expect(done).toContain("Mercury 同步失敗：沒有設定 MERCURY_API_TOKEN");
      // The failure above it is not called 全部完成
      expect(done).toContain("還有沒完成的部分，下次同步會再試。");
      expect(done).not.toContain("全部完成");
      expect(done).not.toContain("hx-get"); // 跑完就不再輪詢
      expect(await count("sync_requests")).toBe(1);
      expect(await count("audit_log WHERE action = 'sync'")).toBe(1);
      // 沒有在跑：進度區塊預設隱藏，按下同步時才顯示「同步中…」
      const idle = await (await get("/")).text();
      expect(idle).toContain('class="sync-status small muted idle"');
      expect(idle).toContain('hx-indicator="#sync-status"');
    } finally {
      await wf.dispose();
    }
  });

  it("超過 30 分鐘沒有回報的背景同步顯示失敗（看進度不寫資料庫），可以重新開始；在跑的再按一次沿用同一個", async () => {
    const wf = fakeWorkflow<{ id: string }>();
    const E = envWith({ SYNC: wf.binding });
    // A run that started 31 minutes ago and has not reported since.
    const { req: quiet } = await startSync(E, "user", Date.now() - 31 * 60_000);
    const stale = await (await get(`/sync/${quiet.id}`, { env: E })).text();
    expect(stale).toContain("背景同步失敗：沒有跑完");
    expect(stale).not.toContain("hx-get");
    expect(await one("SELECT status FROM sync_requests WHERE id = ?", quiet.id)).toEqual({ status: "running" });
    expect(await (await get("/", { env: E })).text()).toContain('class="sync-status small muted idle"');
    // 立刻同步 starts a new one; pressing it again while that one runs keeps it
    const html = await (await post("/sync", {}, { env: E })).text();
    const id = html.match(/hx-get="\/sync\/([0-9A-Z]+)"/)?.[1];
    expect(id).toBeTruthy();
    expect(id).not.toBe(quiet.id);
    expect(await (await post("/sync", {}, { env: E })).text()).toContain(`hx-get="/sync/${id}"`);
    expect(await count("sync_requests")).toBe(2);
    expect(wf.created).toHaveLength(2);
    expect(await count("audit_log WHERE action = 'sync'")).toBe(2);
    expect((await get("/sync/NOPE")).status).toBe(200);
  });

  it("設了 ENV_NAME 就在每一頁標出環境名稱，正式環境不顯示", async () => {
    const page = await (await get("/", { env: envWith(staging) })).text();
    expect(page).toContain('class="env-tag"');
    expect(page).toContain("<title>[staging] ");
    expect(await (await get("/")).text()).not.toContain("env-tag");
  });

  it("the tag says the data is the Mercury sandbox's only where it is", async () => {
    const tag = async (...variations: Parameters<typeof envWith>) => (await (await get("/", { env: envWith(...variations) })).text()).match(/<div class="env-tag"[^>]*>/)?.[0];
    expect(await tag(staging, sandbox)).toContain("Mercury 沙盒");
    expect(await tag(staging)).not.toContain("沙盒");
  });

  it("列表上改分類：回傳更新後的那一列，並標成已確認", async () => {
    const a = await upsertSourceTxn(db(), src());
    const res = await post(`/transactions/${a.id}/category`, { category_code: "6200" });
    expect(res.status).toBe(200);
    const htmlText = await res.text();
    expect(htmlText).toContain(`id="t-${a.id}"`);
    expect(htmlText).toContain("已確認");
    expect((await getTxn(db(), a.id))!.category_code).toBe("6200");
  });

  it("待確認頁確認並存成規則：同對象其他待確認的交易一起分類", async () => {
    const a = await upsertSourceTxn(db(), src());
    const b = await upsertSourceTxn(db(), src());
    const res = await post(`/transactions/${a.id}/confirm`, { category_code: "6200", make_rule: "1" });
    expect(res.status).toBe(200);
    // Its own card goes, and the other's with it
    expect(await res.text()).toBe(`<div id="r-${b.id}" hx-swap-oob="delete"></div>`);
    expect(await count("rules WHERE payee_type = 'equals' AND payee_value = 'GITHUB' AND category_code = '6200'")).toBe(1);
    expect(await getTxn(db(), b.id)).toMatchObject({ category_code: "6200", review_status: "confirmed" });
    expect(await count("transactions WHERE review_status = 'needs_review'")).toBe(0);
  });

  it("已關帳的交易改分類回 409，訊息提示用調整；調整表單可以用", async () => {
    const a = await upsertSourceTxn(db(), src());
    await updateTxnByUser(db(), a.id, { category_code: "6200" });
    await lock("2026-03");
    const res = await post(`/transactions/${a.id}/category`, { category_code: "6210" });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("調整");
    expect((await post(`/transactions/${a.id}/adjust`, { category_code: "6210", reason: "更正" })).status).toBe(303);
    expect(await count("transactions WHERE adjusts_txn_id = ?", a.id)).toBe(2);
  });

  it("a long 原因 reads in full in the 交易 page's 修改紀錄; only the 紀錄 list cuts it", async () => {
    const a = await upsertSourceTxn(db(), src());
    await updateTxnByUser(db(), a.id, { category_code: "6200" });
    await lock("2026-03");
    const reason = "Booked to software in March; the invoice from Example Supplies shows office furniture. ".repeat(4).trim();
    expect(reason.length).toBeGreaterThan(300);
    expect((await post(`/transactions/${a.id}/adjust`, { category_code: "6210", reason })).status).toBe(303);
    expect(await (await get(`/transactions/${a.id}`)).text()).toContain(`原因：${reason}`);
    const ops = await (await get("/activity?tab=ops")).text();
    expect(ops).toContain(`原因：${reason.slice(0, 60)}…`);
    expect(ops).not.toContain(reason);
  });

  it("新增股東代墊：金額用字串解析，支出存成負數", async () => {
    const res = await post("/transactions", { account_id: "owner_paid", txn_date: "2026-03-05", amount: "1,234.5", direction: "out", payee: "Apple", category_code: "1500" });
    expect(res.status).toBe(303);
    const t = await getTxn(db(), res.headers.get("Location")!.split("/").pop()!);
    expect(t).toMatchObject({ amount_cents: -123450, account_id: "owner_paid", category_code: "1500", review_status: "confirmed" });
    expect((await post("/transactions", { account_id: "owner_paid", txn_date: "2026-03-05", amount: "abc", payee: "x", category_code: "6200" })).status).toBe(400);
    expect((await post("/transactions", { account_id: "owner_paid", txn_date: "2999-01-01", amount: "1", payee: "x", category_code: "6200" })).status).toBe(400);
  });

  it("關帳頁：檢查沒過時列出原因，不關帳；檢查的網址回同一個答案", async () => {
    await upsertSourceTxn(db(), src({ date: "2026-02-10" }));
    const res = await post("/periods/2026-02/lock", {});
    expect(res.status).toBe(409);
    const refusal = await res.text();
    expect(await count("period_locks")).toBe(0);
    const check = await (await get("/periods/2026-02/check")).json<{ ok: boolean; problems: string[] }>();
    expect(check.ok).toBe(false);
    // The full list, the month's own and the accounts', in the check and in the refusal alike
    expect(check.problems).toEqual(expect.arrayContaining(["還有 1 筆待確認的交易", "Checking 還沒有銀行餘額"]));
    expect(refusal.split("\n")).toEqual(["2026-02 不能關帳：", ...check.problems.map((p) => `・${p}`)]);
  });

  it("關帳頁 lists, for every month not yet closed, what still stands in the way of closing it, or that it can be closed; the accounts' problems once, above the cards", async () => {
    const today = bizDate();
    const thisMonth = today.slice(0, 7);
    await upsertSourceTxn(db(), src({ date: "2026-01-10" })); // stays 待確認
    const b = await upsertSourceTxn(db(), src({ date: "2026-02-10" }));
    await updateTxnByUser(db(), b.id, { category_code: "6200" });
    const c = await upsertSourceTxn(db(), src({ date: today }));
    await updateTxnByUser(db(), c.id, { category_code: "6200" });
    await upsertSourceTxn(db(), src({ date: "2025-12-10" }));
    await lock("2025-12");
    /** The card of one month on the page */
    const row = (page: string, period: string) => {
      const at = page.indexOf(`>${period}</a>`);
      expect(at, period).toBeGreaterThan(-1);
      return page.slice(at, page.indexOf("</article>", at));
    };
    /** A row's 關帳 button, or undefined when it has none */
    const closeButton = (row: string) => row.match(/<button[^>]*>關帳<\/button>/)?.[0];
    const ACCOUNTS = "關帳前要先處理的帳戶問題";
    const POINTER = "只差上方的帳戶問題";

    // The bank has not reported a balance yet. That belongs to the accounts: listed once, above the cards. Each month
    // lists its own problems; 2026-02 has none of its own, so it points up to the accounts instead of saying 可以關帳.
    let page = await html("/periods");
    expect(page.slice(0, page.indexOf('class="period-cards"'))).toContain(ACCOUNTS);
    expect(page.split("<li>Checking 還沒有銀行餘額</li>")).toHaveLength(2);
    for (const p of ["2026-01", "2026-02", thisMonth]) {
      const { month, accounts } = await checkClose(db(), p, today);
      expect(accounts).toContain("Checking 還沒有銀行餘額");
      for (const problem of month) expect(row(page, p)).toContain(`<li>${problem}</li>`);
      expect(row(page, p)).not.toContain("可以關帳");
    }
    expect(row(page, "2026-01")).toContain("<li>還有 1 筆待確認的交易</li>");
    expect(row(page, "2026-01")).not.toContain(POINTER);
    expect(row(page, thisMonth)).toContain("<li>這個月還沒結束</li>");
    expect(row(page, "2026-02")).toContain(POINTER);
    // 關帳 is offered disabled on an ended month it would refuse, every reason as its title; not at all on the month in progress
    for (const p of ["2026-01", "2026-02"]) {
      expect(closeButton(row(page, p)), p).toMatch(/\sdisabled[\s=>]/);
      expect(closeButton(row(page, p)), p).toContain(`title="${(await checkClose(db(), p, today)).problems.join("；")}"`);
    }
    expect(closeButton(row(page, thisMonth))).toBeUndefined();

    // The bank agrees: 2026-01 still has its 待確認 交易, the month in progress has not ended, 2026-02 can be closed
    const book = (await one<{ s: number }>("SELECT SUM(amount_cents) AS s FROM transactions WHERE account_id = 'chk' AND status = 'posted'"))!.s;
    await bankReports("chk", book);
    await bankReports("sav", 0);
    page = await html("/periods");
    expect(page).not.toContain(ACCOUNTS);
    expect(page).not.toContain(POINTER);
    expect(row(page, "2026-01")).toContain("<li>還有 1 筆待確認的交易</li>");
    expect(row(page, "2026-01")).not.toContain("還沒有銀行餘額");
    expect(closeButton(row(page, "2026-01"))).toMatch(/\sdisabled[\s=>]/);
    expect(row(page, thisMonth)).toContain("<li>這個月還沒結束</li>");
    expect(row(page, "2026-02")).toContain("可以關帳");
    expect(row(page, "2026-02")).not.toContain("還有");
    expect(closeButton(row(page, "2026-02"))).toBe('<button type="submit">關帳</button>');
    expect(row(page, "2025-12")).not.toContain("可以關帳"); // closed: nothing to check
    expect(await count("period_locks")).toBe(1); // showing the checks closes nothing
  });

  it("關帳頁 does not say a month whose 交易 date is malformed can be closed: its close check says the month is malformed, as 關帳 would", async () => {
    const t = await upsertSourceTxn(db(), src({ date: "2026-02-10" }));
    await updateTxnByUser(db(), t.id, { category_code: "6200" });
    await db().prepare("UPDATE transactions SET txn_date = '2025-13-05'").run(); // sorts before today, so "has ended"
    const book = (await one<{ s: number }>("SELECT SUM(amount_cents) AS s FROM transactions WHERE account_id = 'chk' AND status = 'posted'"))!.s;
    await bankReports("chk", book);
    await bankReports("sav", 0);

    expect(await checkClose(db(), "2025-13", bizDate())).toMatchObject({ ok: false, problems: ["月份格式不對"] });
    const page = await html("/periods");
    const at = page.indexOf('id="p-2025-13"');
    expect(at).toBeGreaterThan(-1);
    const card = page.slice(at, page.indexOf("</article>", at));
    expect(card).toContain("月份格式不對");
    expect(card).not.toContain("可以關帳");
  });

  it("關帳頁：解除關帳後，總覽馬上出現那個月還沒關帳的警示", async () => {
    await upsertSourceTxn(db(), src({ date: "2025-03-10" }));
    await lock("2025-03");
    expect(await html("/")).not.toContain("2025-03 還沒關帳");
    expect((await post("/periods/2025-03/unlock", { reason: "會計師要求更正" })).status).toBe(303);
    expect(await html("/")).toContain("2025-03 還沒關帳");
  });

  it("匯出 CSV：有 BOM、當附件下載、擋公式注入", async () => {
    await upsertSourceTxn(db(), src({ payee_raw: '=HYPERLINK("http://x")', description: "a,b" }));
    const res = await get("/transactions/export.csv");
    expect(res.headers.get("Content-Disposition")).toContain("attachment");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(text).toContain('"a,b"');
    expect(text).toContain(",-49.00,");
    expect(text).not.toContain("'-49.00"); // 負數不能加引號，否則 Excel 當成文字
    expect((await get("/reports/export.csv?from=2026-03-01&to=2026-03-31")).status).toBe(200);
    expect((await get("/reports/5472.csv")).status).toBe(200);
  });

  it("報表的期間是一個選單：年份、全年／今年至今／各月（標出已關帳）／自訂日期；標出期間是否全部關帳", async () => {
    await upsertSourceTxn(db(), src({ date: "2025-11-10" }));
    await upsertSourceTxn(db(), src({ date: "2026-02-10" }));
    await lock("2026-02");
    await lock("2026-03");
    const page = await (await get("/reports?year=2026&month=02")).text();
    expect(page).toContain("2026-02-01 – 2026-02-28");
    expect(page).toContain('<option value="2026" selected="">2026（已關 2 個月）</option>');
    expect(page).toContain('<option value="2025">2025</option>'); // 有交易的年份
    expect(page).toContain('<option value="02" selected="">2 月（已關帳）</option>');
    expect(page).toContain('<option value="03">3 月（已關帳）</option>');
    expect(page).toContain("已全部關帳");
    expect(page).toContain('href="/reports/5472.csv?from=2026-02-01&amp;to=2026-02-28"');
    // 全年、自訂日期
    const year = await (await get("/reports?year=2026&month=all")).text();
    expect(year).toContain("2026-01-01 – 2026-12-31");
    expect(year).toContain('<option value="all" selected="">全年</option>');
    expect(year).toContain("有 10 個月還沒關帳（2026-01 到 2026-12 之間）");
    const custom = await (await get("/reports?year=2026&month=custom&from=2026-02-05&to=2026-03-20")).text();
    expect(custom).toContain("2026-02-05 – 2026-03-20");
    expect(custom).toContain('<option value="custom" selected="">自訂日期…</option>');
    // 過去年份的「今年至今」就是全年；舊連結照樣可用
    expect(await (await get("/reports?year=2025&month=ytd")).text()).toContain("2025-01-01 – 2025-12-31");
    expect(await (await get("/reports?period=2026-03")).text()).toContain("2026-03-01 – 2026-03-31");
    expect(await (await get("/reports?from=2026-01-01&to=2026-01-15")).text()).toContain('<option value="custom" selected="">');
    expect(await (await get("/reports?year=2026&month=13")).text()).toContain("2026-01-01 – 2026-12-31");
    expect(await (await get("/periods")).text()).toContain('href="/reports?period=2026-03"');
  });

  it("when the reports page shows 股東往來, then each Form 5472 line names its 會計科目", async () => {
    const page = await (await get("/reports")).text();
    for (const line of ["股東注資（3000）", "股東提領（3100）", "股東借款：借入（3200）", "股東借款：還出（3200）", "股東代墊的費用", "代墊款還款（3300）"]) {
      expect(page).toContain(`<td>${line}</td>`);
    }
  });

  it("設定和規則可以儲存", async () => {
    expect((await post("/settings", { owner_names: "Wang Xiaoming\nXM Wang", large_amount: "2,500", confidence_threshold: "0.9", ai_trust_min_confirmed: "3" })).status).toBe(303);
    const settings = await (await get("/settings")).text();
    expect(settings).toContain("XM Wang");
    expect(settings).toMatch(/name="large_amount" value="2500.00"/); // the form is filled with what parseDollars reads back
    // 沒填公司名稱時顯示 Ledger Book、外觀跟著系統
    const before = await (await get("/")).text();
    expect(before).toContain('<span class="org-name">Ledger Book</span>');
    expect(before).not.toContain("data-theme=");
    expect((await post("/settings", { company_name: "Acme LLC", theme: "dark", large_amount: "2,500", confidence_threshold: "0.9", ai_trust_min_confirmed: "3" })).status).toBe(303);
    const after = await (await get("/")).text();
    expect(after).toContain('<span class="org-name">Acme LLC</span>');
    expect(after).toContain('data-theme="dark"');
    expect((await post("/settings", { theme: "purple", large_amount: "2,500", confidence_threshold: "0.9", ai_trust_min_confirmed: "3" })).status).toBe(400);
    expect((await post("/settings", { owner_names: "", large_amount: "x", confidence_threshold: "0.9", ai_trust_min_confirmed: "3" })).status).toBe(400);
    expect((await post("/rules", { desc_type: "contains", desc_value: "aws", direction: "out", amount_min: "", amount_max: "100", priority: "50", category_code: "6200", auto_confirm: "1" })).status).toBe(303);
    expect(await count("rules WHERE desc_value = 'AWS' AND payee_value IS NULL AND amount_max_cents = 10000 AND priority = 50")).toBe(1);
    const rules = await (await get("/rules")).text();
    expect(rules).toMatch(/name="amount_min" inputmode="decimal" value=""/);
    expect(rules).toMatch(/name="amount_max" inputmode="decimal" value="100.00"/);
    expect((await post("/rules", { desc_type: "contains", desc_value: "x", priority: "50", category_code: "0000" })).status).toBe(400);
  });
});

describe("工具函式", () => {
  it("日期整理：帶時間取那一天、不存在的日子和看不懂的格式回 null；月底", () => {
    expect(normalizeDay("2026-11-11")).toBe("2026-11-11");
    expect(normalizeDay("2026-11-11T23:30:00-07:00")).toBe("2026-11-11"); // 不換時區
    expect(normalizeDay("2026-02-30")).toBeNull();
    expect(normalizeDay("garbage")).toBeNull();
    expect(normalizeDay(undefined)).toBeNull();
    expect(monthEnd("2026-02")).toBe("2026-02-28");
    expect(monthEnd("2024-02")).toBe("2024-02-29");
    expect(monthEnd("2026-12")).toBe("2026-12-31");
    expect(monthEnd("2026-13")).toBeNull();
    expect(monthEnd("garb")).toBeNull();
  });

  it("關帳頁遇到日期格式壞掉的交易不會整頁掛掉", async () => {
    await upsertSourceTxn(db(), src());
    await db().prepare("UPDATE transactions SET txn_date = 'garbage'").run();
    const res = await get("/periods");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("日期格式不對");
  });

  it("美元字串轉成分", () => {
    expect(parseDollars("49")).toBe(4900);
    expect(parseDollars("$1,234.56")).toBe(123456);
    expect(parseDollars("0.07")).toBe(7);
    expect(parseDollars("19.9")).toBe(1990);
    expect(parseDollars("-5.25")).toBe(-525);
    expect(parseDollars("1.005")).toBeNull();
    expect(parseDollars("abc")).toBeNull();
    expect(parseDollars("")).toBeNull();
    // Past what integer cents can hold exactly, an amount would be recorded as another one (rule 5)
    expect(parseDollars("90071992547409.91")).toBe(Number.MAX_SAFE_INTEGER);
    for (const big of ["90071992547409.92", "-90071992547409.92", "99999999999999999999"]) expect(parseDollars(big), big).toBeNull();
  });
  it("金額顯示", () => {
    expect(fmtMoney(123456)).toBe("$1,234.56");
    expect(fmtMoney(-5)).toBe("-$0.05");
    expect(fmtMoney(0)).toBe("$0.00");
  });
  it("the plain decimal form of an amount (CSV, form values, AI payloads) reads back through parseDollars to the same cents", () => {
    expect(fmtDollars(1234)).toBe("12.34");
    expect(fmtDollars(-123456)).toBe("-1234.56");
    expect(fmtDollars(5)).toBe("0.05");
    expect(fmtDollars(-5)).toBe("-0.05");
    expect(fmtDollars(0)).toBe("0.00");
    expect(fmtDollars(-0)).toBe("0.00");
    expect(fmtDollars(500000)).toBe("5000.00");
    for (const cents of [0, 1, -1, 7, 99, -99, 100, -100, 4900, -123456, 1_000_000_000_00, -1_000_000_000_01, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER]) {
      expect(parseDollars(fmtDollars(cents)), String(cents)).toBe(cents);
    }
    // Money is integer cents (rule 5): anything else is a bug upstream, not a value to round.
    for (const bad of [12.5, Number.NaN, Infinity, 2 ** 53]) expect(() => fmtDollars(bad)).toThrow(RangeError);
  });
  it("對象名稱整理", () => {
    expect(normPayee("SQ *Blue Bottle Coffee #1234")).toBe("BLUE BOTTLE COFFEE");
    expect(normPayee("PAYPAL *NAMECHEAP")).toBe("NAMECHEAP");
    expect(normPayee("GitHub")).toBe("GITHUB");
    expect(normPayee("Amazon Web Services 8834-221")).toBe("AMAZON WEB SERVICES");
    expect(normPayee("7-Eleven")).toBe("7-ELEVEN");
    expect(normPayee("  ")).toBe("");
    expect(normPayee("12345")).toBe("12345");
  });
  it("日期：懷俄明州時間，含夏令時間", () => {
    expect(bizDate("2026-01-01T06:59:00Z")).toBe("2025-12-31"); // MST = UTC-7
    expect(bizDate("2026-01-01T07:00:00Z")).toBe("2026-01-01");
    expect(bizDate("2026-07-01T05:59:00Z")).toBe("2026-06-30"); // MDT = UTC-6
    expect(bizDate("2026-07-01T06:00:00Z")).toBe("2026-07-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });
  it("ULID 依時間排序；CSV 轉義", () => {
    expect(ulid(1000) < ulid(2000)).toBe(true);
    expect(ulid()).toHaveLength(26);
    expect(csvCell('a"b')).toBe('"a""b"');
    expect(csvCell(-5)).toBe("-5");
    expect(csvCell("-50.00")).toBe("-50.00");
    expect(csvCell("-1+2")).toBe("'-1+2");
    expect(csvCell("+12")).toBe("'+12");
    expect(csvCell(null)).toBe("");
  });
});
