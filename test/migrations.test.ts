import { applyD1Migrations, env, reset } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { count, one } from "./helpers";

describe("資料表遷移", () => {
  it("0004 在有交易的資料庫上也能套用：舊帳戶變成一般銀行帳戶，新的帳戶子類型可以用", async () => {
    await reset();
    const all = env.TEST_MIGRATIONS;
    const i = all.findIndex((m) => m.name.startsWith("0004"));
    await applyD1Migrations(env.DB, all.slice(0, i));
    await env.DB.batch([
      env.DB.prepare("INSERT INTO money_accounts (id, name, kind, source, external_id, opening_date, source_balance_cents, last_synced_at) VALUES ('mercury_A1', 'Checking', 'bank', 'mercury', 'A1', '2025-01-01', 4900, '2026-03-01T00:00:00Z')"),
      env.DB.prepare(`INSERT INTO transactions (id, account_id, source, external_id, txn_date, source_date, amount_cents, category_code, status, review_status, created_at, updated_at, updated_by)
        VALUES ('t1', 'mercury_A1', 'mercury', 'x1', '2026-03-01', '2026-03-01', 4900, '4000', 'posted', 'confirmed', 'n', 'n', 'u')`),
      env.DB.prepare("INSERT INTO daily_balances (date, account_id, book_balance_cents) VALUES ('2026-03-01', 'mercury_A1', 4900)"),
    ]);
    await applyD1Migrations(env.DB, all);

    expect(await one("SELECT name, kind, subtype, source_balance_cents FROM money_accounts WHERE id = 'mercury_A1'")).toEqual({ name: "Checking", kind: "bank", subtype: "deposit", source_balance_cents: 4900 });
    expect(await count("money_accounts WHERE id = 'owner_paid'")).toBe(1);
    expect(await count("transactions WHERE account_id = 'mercury_A1'")).toBe(1);
    expect(await count("categories WHERE code = '4970'")).toBe(1);
    await env.DB.prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, opening_date) VALUES ('c', 'Card', 'bank', 'credit', 'mercury', '2025-01-01')").run();
    await expect(env.DB.prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, opening_date) VALUES ('z', 'Z', 'bank', 'other', 'mercury', '2025-01-01')").run()).rejects.toThrow();
  });

  it("0013 規則改成多條件：原本的對象、描述規則轉成新欄位，其他設定和命中次數保留", async () => {
    await reset();
    const all = env.TEST_MIGRATIONS;
    const i = all.findIndex((m) => m.name.startsWith("0013"));
    expect(i).toBeGreaterThan(0);
    await applyD1Migrations(env.DB, all.slice(0, i));
    await env.DB.batch([
      env.DB.prepare("INSERT INTO rules (id, priority, match_field, match_type, match_value, direction, amount_max_cents, category_code, auto_confirm, active, hit_count, created_at) VALUES ('p', 10, 'payee_norm', 'equals', 'GITHUB', 'out', 5000, '6200', 1, 1, 7, 'x')"),
      env.DB.prepare("INSERT INTO rules (id, priority, match_field, match_type, match_value, category_code, auto_confirm, active, created_at) VALUES ('d', 20, 'description', 'contains', 'AWS', '6200', 0, 0, 'y')"),
    ]);
    await applyD1Migrations(env.DB, all.slice(i));
    const { results } = await env.DB.prepare("SELECT id, priority, payee_type, payee_value, desc_type, desc_value, gl_code, direction, amount_max_cents, auto_confirm, active, hit_count FROM rules ORDER BY id").all();
    expect(results).toEqual([
      { id: "d", priority: 20, payee_type: null, payee_value: null, desc_type: "contains", desc_value: "AWS", gl_code: null, direction: null, amount_max_cents: null, auto_confirm: 0, active: 0, hit_count: 0 },
      { id: "p", priority: 10, payee_type: "equals", payee_value: "GITHUB", desc_type: null, desc_value: null, gl_code: null, direction: "out", amount_max_cents: 5000, auto_confirm: 1, active: 1, hit_count: 7 },
    ]);
  });

  it("0017 匯入到一半的位置複製到各自的帳戶上，接著跑的地方不變；設定裡舊的那一列留著", async () => {
    await reset();
    const all = env.TEST_MIGRATIONS;
    const i = all.findIndex((m) => m.name.startsWith("0017"));
    const drop = all.findIndex((m) => m.name.endsWith("_drop_mercury_cursors.sql"));
    expect(i).toBeGreaterThan(0);
    expect(drop).toBeGreaterThan(i);
    await applyD1Migrations(env.DB, all.slice(0, i));
    const bank = { start: "2025-04-02", offset: 200 };
    const card = { start: "2025-05-02", offset: 100, after: "x99" };
    const fund = { start: "", offset: 0, tcursor: 300 };
    await env.DB.batch([
      env.DB.prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date) VALUES ('mercury_A1', 'Checking', 'bank', 'deposit', 'mercury', 'A1', '2025-06-01'), ('mercury_C1', 'Card', 'bank', 'credit', 'mercury', 'C1', '2025-07-01'), ('mercury_T1', 'Treasury', 'bank', 'treasury', 'mercury', 'T1', '2025-08-01'), ('mercury_A2', 'Savings', 'bank', 'deposit', 'mercury', 'A2', '2025-06-01')"),
      env.DB.prepare("INSERT INTO settings (key, value_json, updated_at) VALUES ('mercury_cursors', ?, 'x'), ('company_name', '\"Example LLC\"', 'x')").bind(JSON.stringify({ mercury_A1: bank, mercury_C1: card, mercury_T1: fund })),
    ]);
    await applyD1Migrations(env.DB, all.slice(i, drop));
    const { results } = await env.DB.prepare("SELECT id, sync_position FROM money_accounts WHERE source = 'mercury' ORDER BY id").all<{ id: string; sync_position: string | null }>();
    expect(results.map((r) => [r.id, r.sync_position && JSON.parse(r.sync_position)])).toEqual([
      ["mercury_A1", bank],
      ["mercury_A2", null], // 已經匯入完的帳戶沒有位置
      ["mercury_C1", card],
      ["mercury_T1", fund],
    ]);
    // 舊的那一列留著：migrate 之後、deploy 之前還在跑的舊程式靠它接著匯入
    const old = await one<{ value_json: string }>("SELECT value_json FROM settings WHERE key = 'mercury_cursors'");
    expect(JSON.parse(old!.value_json)).toEqual({ mercury_A1: bank, mercury_C1: card, mercury_T1: fund });
    expect(await one("SELECT value_json FROM settings WHERE key = 'company_name'")).toEqual({ value_json: '"Example LLC"' });
  });

  it("drop_mercury_cursors: the sync position 0017 left in settings goes; the accounts keep theirs, other settings stay", async () => {
    await reset();
    const all = env.TEST_MIGRATIONS;
    const i = all.findIndex((m) => m.name.endsWith("_drop_mercury_cursors.sql"));
    expect(i).toBeGreaterThan(0);
    await applyD1Migrations(env.DB, all.slice(0, i));
    const bank = JSON.stringify({ start: "2025-04-02", offset: 200 });
    await env.DB.batch([
      env.DB.prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date, sync_position) VALUES ('mercury_A1', 'Checking', 'bank', 'deposit', 'mercury', 'A1', '2025-06-01', ?)").bind(bank),
      env.DB.prepare("INSERT INTO settings (key, value_json, updated_at) VALUES ('mercury_cursors', ?, 'x'), ('company_name', '\"Example LLC\"', 'x')").bind(JSON.stringify({ mercury_A1: JSON.parse(bank) })),
    ]);
    await applyD1Migrations(env.DB, all.slice(i, i + 1));
    expect(await count("settings WHERE key = 'mercury_cursors'")).toBe(0);
    expect(await one("SELECT sync_position FROM money_accounts WHERE id = 'mercury_A1'")).toEqual({ sync_position: bank });
    expect(await one("SELECT value_json FROM settings WHERE key = 'company_name'")).toEqual({ value_json: '"Example LLC"' });
  });

  it("read_to: an import cut short before goes on at its page; how far down each listing was read is not known", async () => {
    await reset();
    const all = env.TEST_MIGRATIONS;
    const i = all.findIndex((m) => m.name.endsWith("_read_to.sql"));
    expect(i).toBeGreaterThan(0);
    await applyD1Migrations(env.DB, all.slice(0, i));
    const add = "INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date, sync_position) VALUES";
    await env.DB.batch([
      env.DB.prepare(`${add} ('mercury_A1', 'Checking', 'bank', 'deposit', 'mercury', 'A1', '2025-06-01', '{"start":"2025-04-02","offset":200}')`),
      env.DB.prepare(`${add} ('mercury_A2', 'Savings', 'bank', 'deposit', 'mercury', 'A2', '2025-06-01', NULL)`),
    ]);
    await applyD1Migrations(env.DB, all.slice(i, i + 1));
    const { results } = await env.DB.prepare("SELECT sync_position, read_to FROM money_accounts WHERE source = 'mercury' ORDER BY id").all();
    expect(results).toEqual([{ sync_position: '{"page":{"start":"2025-04-02","offset":200}}', read_to: null }, { sync_position: null, read_to: null }]);
  });

  it("rules_to_uncategorized: a 規則 to 待分類 is turned off, the others stay as they are", async () => {
    await reset();
    const all = env.TEST_MIGRATIONS;
    const i = all.findIndex((m) => m.name.endsWith("_rules_to_uncategorized.sql"));
    expect(i).toBeGreaterThan(0);
    await applyD1Migrations(env.DB, all.slice(0, i));
    await env.DB.prepare("INSERT INTO rules (id, gl_code, category_code, active, created_at) VALUES ('a', '500 - Office', '9999', 1, 'x'), ('b', '600 - Travel', '6200', 1, 'x'), ('c', '700 - Other', '6200', 0, 'x')").run();
    await applyD1Migrations(env.DB, all.slice(i));
    expect((await env.DB.prepare("SELECT id, active FROM rules ORDER BY id").all()).results).toEqual([{ id: "a", active: 0 }, { id: "b", active: 1 }, { id: "c", active: 0 }]);
  });

  it("interest_line: 6045 has its line on Schedule C from 2026 on and the one before; an IRS 對應 the owner wrote is kept", async () => {
    const all = env.TEST_MIGRATIONS;
    const i = all.findIndex((m) => m.name.endsWith("_interest_line.sql"));
    expect(i).toBeGreaterThan(0);
    const after = async (own?: string) => {
      await reset();
      await applyD1Migrations(env.DB, all.slice(0, i));
      if (own) await env.DB.prepare("UPDATE categories SET irs_ref = ? WHERE code = '6045'").bind(own).run();
      await applyD1Migrations(env.DB, all.slice(i));
      return one("SELECT irs_ref FROM categories WHERE code = '6045'");
    };
    expect(await after()).toEqual({ irs_ref: "Schedule C 第 16c 行（2025 年度及以前是第 16b 行）" });
    expect(await after("My own words")).toEqual({ irs_ref: "My own words" });
  });

  it("command_provider: an AI 指令 conversation records the AI it started with, and every one so far started on Claude", async () => {
    await reset();
    const all = env.TEST_MIGRATIONS;
    const i = all.findIndex((m) => m.name.endsWith("_command_provider.sql"));
    expect(i).toBeGreaterThan(0);
    await applyD1Migrations(env.DB, all.slice(0, i));
    await env.DB.prepare("INSERT INTO command_conversations (id, title, created_at, updated_at) VALUES ('c1', 'Example invoices', 'x', 'x')").run();
    await applyD1Migrations(env.DB, all.slice(i));
    expect(await one("SELECT provider FROM command_conversations WHERE id = 'c1'")).toEqual({ provider: "claude" });
    // A row written without it, as code deployed before the migration does, is Claude's too
    await env.DB.prepare("INSERT INTO command_conversations (id, title, created_at, updated_at) VALUES ('c2', 'Example', 'x', 'x')").run();
    expect(await one("SELECT provider FROM command_conversations WHERE id = 'c2'")).toEqual({ provider: "claude" });
  });

  it("0022 偵測續約 moves into the AI 指令: an AI 建議 the owner dismissed is kept as a turned-down payee, the open ones go", async () => {
    await reset();
    const all = env.TEST_MIGRATIONS;
    const i = all.findIndex((m) => m.name.startsWith("0022"));
    expect(i).toBeGreaterThan(0);
    await applyD1Migrations(env.DB, all.slice(0, i));
    await env.DB.prepare(
      `INSERT INTO reminder_suggestions (id, payee_norm, title, category, repeat_months, next_due, reason, status, created_at, updated_at) VALUES
        ('s1', 'EXAMPLE COFFEE', '咖啡', 'other', 12, '2027-01-01', 'x', 'dismissed', '2026-09-01T00:00:00Z', '2026-10-01T00:00:00Z'),
        ('s2', 'EXAMPLE REGISTRAR', '網域續約', 'renewal', 12, '2027-02-01', 'x', 'open', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'),
        ('s3', 'EXAMPLE AGENT', '註冊代理人續約', 'renewal', 12, '2027-03-01', 'x', 'added', '2026-09-01T00:00:00Z', '2026-09-02T00:00:00Z')`,
    ).run();
    await applyD1Migrations(env.DB, all.slice(i));
    expect((await env.DB.prepare("SELECT * FROM renewal_turned_down").all()).results).toEqual([
      { payee_norm: "EXAMPLE COFFEE", title: "咖啡", turned_down_at: "2026-10-01T00:00:00Z" },
    ]);
    // The AI 建議 are gone; one the owner added is remembered by the 提醒事項 it became, which keeps its payee
    expect(await count("sqlite_master WHERE type = 'table' AND name = 'reminder_suggestions'")).toBe(0);
  });
it("stripe_accounts: Stripe accounts and 交易 fit the two rebuilt tables, and every index, trigger and row is kept", async () => {
    await reset();
    const all = env.TEST_MIGRATIONS;
    const i = all.findIndex((m) => m.name.endsWith("_stripe_accounts.sql"));
    expect(i).toBeGreaterThan(0);
    await applyD1Migrations(env.DB, all.slice(0, i));
    await env.DB.batch([
      env.DB.prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date, source_balance_cents, source_balance_at, last_synced_at, sync_position) VALUES ('mercury_A1', 'Checking', 'bank', 'deposit', 'mercury', 'A1', '2025-01-01', 4900, '2026-03-02T00:00:00Z', '2026-03-02T00:00:00Z', '{\"start\":\"2026-03-01\",\"offset\":0}'), ('mercury_C1', 'Card', 'bank', 'credit', 'mercury', 'C1', '2025-02-01', -100, NULL, NULL, NULL)"),
      env.DB.prepare(`INSERT INTO transactions (id, account_id, source, external_id, txn_date, source_date, source_ts, amount_cents, payee_raw, payee_norm, description, category_code, status, review_status, classified_by, ai_confidence, ai_reason, ai_attempts, note, raw_json, created_at, updated_at, updated_by) VALUES
        ('t1', 'mercury_A1', 'mercury', 'x1', '2026-02-01', '2026-02-01', '2026-02-01T18:00:00Z', 5000, 'Example Client', 'EXAMPLE CLIENT', 'Invoice', '4000', 'posted', 'confirmed', 'user', NULL, NULL, 0, 'a note', '{}', 'n', 'n', 'u'),
        ('t2', 'mercury_A1', 'mercury', 'x2', '2026-03-01', '2026-03-01', NULL, -100, 'Example Card', 'EXAMPLE CARD', NULL, '8000', 'posted', 'auto', 'fixed', NULL, NULL, 0, NULL, '{}', 'n', 'n', 'u'),
        ('t3', 'mercury_C1', 'mercury', 'x3', '2026-03-01', '2026-03-01', NULL, 100, 'Example Card', 'EXAMPLE CARD', NULL, '8000', 'posted', 'auto', 'fixed', NULL, NULL, 0, NULL, '{}', 'n', 'n', 'u'),
        ('t4', 'mercury_A1', 'mercury', 'x4', '2026-03-03', '2026-03-03', NULL, -2500, 'Example Cloud', 'EXAMPLE CLOUD', NULL, '6200', 'posted', 'needs_review', 'ai:test', 0.7, 'looks like hosting', 1, NULL, '{}', 'n', 'n', 'u')`),
      env.DB.prepare("UPDATE transactions SET linked_txn_id = CASE id WHEN 't2' THEN 't3' ELSE 't2' END WHERE id IN ('t2', 't3')"),
      env.DB.prepare(`INSERT INTO transactions (id, account_id, source, txn_date, source_date, amount_cents, category_code, status, review_status, classified_by, adjusts_txn_id, created_at, updated_at, updated_by) VALUES
        ('a1', 'mercury_A1', 'manual', '2026-03-05', '2026-02-01', -5000, '4000', 'posted', 'confirmed', 'user', 't1', 'n', 'n', 'u'),
        ('a2', 'mercury_A1', 'manual', '2026-03-05', '2026-02-01', 5000, '4950', 'posted', 'confirmed', 'user', 't1', 'n', 'n', 'u')`),
      env.DB.prepare("INSERT INTO receipts (id, txn_id, r2_key, filename, content_type, size_bytes, sha256, uploaded_at, uploaded_by) VALUES ('r1', 't4', 'receipts/t4/r1', 'invoice.pdf', 'application/pdf', 10, 'abc', 'n', 'u')"),
      env.DB.prepare("INSERT INTO daily_balances (date, account_id, book_balance_cents, source_balance_cents) VALUES ('2026-03-02', 'mercury_A1', 4900, 4900)"),
      env.DB.prepare("INSERT INTO rules (id, payee_type, payee_value, category_code, created_at) VALUES ('r1', 'contains', 'EXAMPLE', '6200', 'n')"),
      env.DB.prepare("INSERT INTO webhook_events (id, event_type, resource_id, outcome, received_at) VALUES ('e1', 'transaction.created', 'x1', 'ok', 'n')"),
      env.DB.prepare("INSERT INTO period_locks (period, locked_at) VALUES ('2026-02', 'n')"),
    ]);
    const schema = () => env.DB.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('index', 'trigger') ORDER BY name").all();
    const rows = async () => ({
      accounts: (await env.DB.prepare("SELECT * FROM money_accounts ORDER BY id").all()).results,
      txns: (await env.DB.prepare("SELECT * FROM transactions ORDER BY id").all()).results,
      receipts: (await env.DB.prepare("SELECT * FROM receipts").all()).results,
      balances: (await env.DB.prepare("SELECT * FROM daily_balances").all()).results,
    });
    const columns = async (t: string) => (await env.DB.prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${t}')`).all()).results;
    const before = { schema: (await schema()).results, rows: await rows(), accounts: await columns("money_accounts"), txns: await columns("transactions") };

    await applyD1Migrations(env.DB, all.slice(i, i + 1)); // 0024 alone: a later migration may add its own tables and indexes

    // Every index and trigger is there as it was, and every row and column of both tables is unchanged
    expect((await schema()).results).toEqual(before.schema);
    expect(await rows()).toEqual(before.rows);
    expect(await columns("money_accounts")).toEqual(before.accounts);
    expect(await columns("transactions")).toEqual(before.txns);
    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
    expect(await count("sqlite_master WHERE name LIKE '%_copy' OR name LIKE '%_new'")).toBe(0);

    // A Stripe account and its 交易 are allowed; other sources and subtypes still are not
    await env.DB.prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, external_id, opening_date) VALUES ('stripe_acct_test1', 'Stripe', 'bank', 'stripe', 'stripe', 'acct_test1', '2025-03-01')").run();
    await env.DB.prepare(`INSERT INTO transactions (id, account_id, source, external_id, txn_date, source_date, amount_cents, category_code, status, review_status, created_at, updated_at, updated_by)
      VALUES ('s1', 'stripe_acct_test1', 'stripe', 'txn_test1', '2026-03-10', '2026-03-10', 2000, '9999', 'posted', 'needs_review', 'n', 'n', 'u'), ('s2', 'stripe_acct_test1', 'stripe', 'txn_test1:fee', '2026-03-10', '2026-03-10', -88, '6020', 'posted', 'auto', 'n', 'n', 'u')`).run();
    await expect(env.DB.prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, opening_date) VALUES ('z', 'Z', 'bank', 'deposit', 'paypal', '2025-01-01')").run()).rejects.toThrow();
    await expect(env.DB.prepare("INSERT INTO money_accounts (id, name, kind, subtype, source, opening_date) VALUES ('z', 'Z', 'bank', 'paypal', 'mercury', '2025-01-01')").run()).rejects.toThrow();
    await expect(env.DB.prepare("INSERT INTO transactions (id, account_id, source, txn_date, source_date, amount_cents, status, review_status, created_at, updated_at, updated_by) VALUES ('z', 'mercury_A1', 'paypal', '2026-03-10', '2026-03-10', 1, 'posted', 'auto', 'n', 'n', 'u')").run()).rejects.toThrow();
    // The same balance transaction is recorded once
    await expect(env.DB.prepare("INSERT INTO transactions (id, account_id, source, external_id, txn_date, source_date, amount_cents, status, review_status, created_at, updated_at, updated_by) VALUES ('s3', 'stripe_acct_test1', 'stripe', 'txn_test1', '2026-03-10', '2026-03-10', 2000, 'posted', 'auto', 'n', 'n', 'u')").run()).rejects.toThrow();

    // The guards still refuse what they refused: a closed month, a delete, a stale 調整, a parent that does not exist
    await expect(env.DB.prepare("UPDATE transactions SET category_code = '4950' WHERE id = 't1'").run()).rejects.toThrow(/period locked/);
    await expect(env.DB.prepare("UPDATE transactions SET review_status = 'needs_review' WHERE id = 't1'").run()).rejects.toThrow(/period locked/);
    await expect(env.DB.prepare("INSERT INTO transactions (id, account_id, source, txn_date, source_date, amount_cents, status, review_status, created_at, updated_at, updated_by) VALUES ('z', 'mercury_A1', 'manual', '2026-02-10', '2026-02-10', 1, 'posted', 'auto', 'n', 'n', 'u')").run()).rejects.toThrow(/period locked/);
    await expect(env.DB.prepare("DELETE FROM transactions WHERE id = 't4'").run()).rejects.toThrow(/never deleted/);
    await expect(env.DB.prepare("INSERT INTO transactions (id, account_id, source, txn_date, source_date, amount_cents, category_code, status, review_status, adjusts_txn_id, created_at, updated_at, updated_by) VALUES ('z', 'mercury_A1', 'manual', '2026-03-06', '2026-02-01', -5000, '4000', 'posted', 'confirmed', 't1', 'n', 'n', 'u')").run()).rejects.toThrow(/adjusted meanwhile/);
    await expect(env.DB.prepare("INSERT INTO transactions (id, account_id, source, txn_date, source_date, amount_cents, status, review_status, created_at, updated_at, updated_by) VALUES ('z', 'nowhere', 'manual', '2026-03-10', '2026-03-10', 1, 'posted', 'auto', 'n', 'n', 'u')").run()).rejects.toThrow();

    // The 「Stripe 商品」 condition has its column; a webhook event says where it came from, Mercury for the old ones
    expect(await one("SELECT stripe_product_id FROM rules WHERE id = 'r1'")).toEqual({ stripe_product_id: null });
    expect(await one("SELECT source FROM webhook_events WHERE id = 'e1'")).toEqual({ source: "mercury" });
    await env.DB.prepare("INSERT INTO webhook_events (id, source, event_type, outcome, received_at) VALUES ('evt_test1', 'stripe', 'charge.succeeded', 'ok', 'n')").run();
    await expect(env.DB.prepare("INSERT INTO webhook_events (id, source, event_type, outcome, received_at) VALUES ('e2', 'paypal', 'x', 'ok', 'n')").run()).rejects.toThrow();

    // 4000 holds gross income now: its seed description no longer says the net payout
    const income = await one<{ description: string }>("SELECT description FROM categories WHERE code = '4000'");
    expect(income!.description).not.toMatch(/淨額/);
    expect(income!.description).toMatch(/Stripe/);
  });

  it("stripe_accounts: a 4000 description the owner rewrote is kept", async () => {
    await reset();
    const all = env.TEST_MIGRATIONS;
    const i = all.findIndex((m) => m.name.endsWith("_stripe_accounts.sql"));
    expect(i).toBeGreaterThan(0);
    await applyD1Migrations(env.DB, all.slice(0, i));
    await env.DB.prepare("UPDATE categories SET description = 'My own words' WHERE code = '4000'").run();
    await applyD1Migrations(env.DB, all.slice(i));
    expect(await one("SELECT description FROM categories WHERE code = '4000'")).toEqual({ description: "My own words" });
  });
});
