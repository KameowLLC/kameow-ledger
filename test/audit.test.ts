import { beforeEach, describe, expect, it } from "vitest";
import { CHANGED_SQL, actionInWords, asReadChange, auditEntry, auditHistory, changeLines, commitChange, guardedChange, recordAudit } from "../src/lib/audit";
import { COA_FIELDS, type Category } from "../src/categories";
import { DEADLINE_FIELDS, addCustomDeadline } from "../src/deadlines";
import { say, type Message } from "../src/i18n";
import { TXN_FIELDS, upsertSourceTxn } from "../src/ledger/write";
import { RULE_FIELDS } from "../src/rules";
import { SETTING_FIELDS } from "../src/settings";
import { db, freshDb, one, src } from "./helpers";

beforeEach(freshDb);

describe("操作紀錄", () => {
  it("和寫入放在同一個 batch：寫入失敗時紀錄也不會留下", async () => {
    await expect(
      db().batch([
        auditEntry(db(), { actor: "user", action: "delete", entity: "rule", id: "r1", before: { priority: 1 } }),
        db().prepare("INSERT INTO nope VALUES (1)"),
      ]),
    ).rejects.toThrow();
    expect(await auditHistory(db(), "rule", "r1")).toEqual([]);
  });

  it("依對象查紀錄，新的在前；before/after 存成 JSON，沒給就是 null", async () => {
    await recordAudit(db(), { actor: "user", action: "create", entity: "rule", id: "r1", after: { gl_code: "500" } });
    await recordAudit(db(), { actor: "system", action: "deactivate", entity: "rule", id: "r1" });
    await recordAudit(db(), { actor: "user", action: "create", entity: "rule", id: "r2" });
    const h = await auditHistory(db(), "rule", "r1");
    expect(h.map((r) => [r.actor, r.action, r.after_json])).toEqual([["system", "deactivate", null], ["user", "create", '{"gl_code":"500"}']]);
  });

  it("says what was done, and to what where the page is not the thing's own; an action of an old entry it does not know as it is", () => {
    expect(actionInWords("reclassify")).toBe("請 AI 重新分類");
    expect(actionInWords("update", "rule")).toBe("修改規則");
    // These say what they were done with already; the system is no thing to name
    expect([actionInWords("receipt_add", "transaction"), actionInWords("sync", "system")]).toEqual(["上傳收據", "按下立刻同步"]);
    expect(actionInWords("something_old")).toBe("something_old");
  });

  it("a field outside its entity's vocabulary does not compile", () => {
    // @ts-expect-error: a 設定 that has no label
    auditEntry(db(), { actor: "user", action: "update", entity: "settings", id: "settings", after: { no_such_setting: 1 } });
    // @ts-expect-error: a 規則 field recorded under 會計科目
    auditEntry(db(), { actor: "user", action: "update", entity: "category", id: "6200", after: { payee_value: "GITHUB" } });
  });
});

/** A change as audit_log stores it: before and after as JSON, null when the entry has none. */
const stored = (entity: string, before: unknown, after: unknown) => ({
  entity,
  before_json: before == null ? null : JSON.stringify(before),
  after_json: after == null ? null : JSON.stringify(after),
});

describe("how a change reads (紀錄 and the 交易 page's 修改紀錄)", () => {
  it("a change of 設定 names each setting in Chinese, money in dollars, a list joined, a switch as 是／否", () => {
    const before = { company_name: "", theme: "system", owner_names: [], large_amount_cents: 500000, confidence_threshold: 0.85, reminder_days: 30, archive_email: true };
    const after = { company_name: "Example LLC", theme: "dark", owner_names: ["Jane Doe", "JD Holdings"], large_amount_cents: 200000, confidence_threshold: 0.9, reminder_days: 45, archive_email: false };
    expect(changeLines(stored("settings", before, after))).toEqual([
      "公司名稱：（空） → Example LLC",
      "外觀：跟著系統 → 深色",
      "你的姓名和個人帳戶名稱：（空） → Jane Doe、JD Holdings",
      "大額門檻：$5,000.00 → $2,000.00",
      "AI 信心度門檻：0.85 → 0.9",
      "到期前幾天開始提醒：30 → 45",
      "關帳封存信：是 → 否",
    ]);
  });

  it("a 規則's amount bounds read under their names, in dollars", () => {
    const before = { priority: 100, payee_type: "equals", payee_value: "GITHUB", amount_min_cents: null, amount_max_cents: 5000, category_code: "6200" };
    const after = { ...before, amount_min_cents: 1000, amount_max_cents: 6000 };
    expect(changeLines(stored("rule", before, after))).toEqual(["金額下限：（空） → $10.00", "金額上限：$50.00 → $60.00"]);
  });

  it("a 新增 lists what is set, without the empty fields or the internal ones", () => {
    const row = { id: "d1", key: null, kind: "custom", title: "Registered agent", due_date: "2030-06-01", note: null, repeat_months: 12, category: "renewal", payee_norm: null };
    expect(changeLines(stored("deadline", null, row))).toEqual(["項目：Registered agent", "到期日：2030-06-01", "類別：續約", "重複方式：每年"]);
    const txn = { account_id: "owner", txn_date: "2026-03-10", amount_cents: -4900, payee: "Example Supplies", description: null, category_code: "6200", note: null };
    expect(changeLines(stored("transaction", null, txn))).toEqual(["帳戶：owner", "記帳日：2026-03-10", "金額：-$49.00", "對象：Example Supplies", "分類：6200"]);
  });

  it("a field is called what its form calls it", () => {
    /** Each form by what it writes; `as`: a field recorded in another column, or (null) not as it was filled in */
    const forms: [entity: string, form: Record<string, { label: Message }>, as?: Record<string, string | null>][] = [
      ["settings", SETTING_FIELDS, { large_amount: "large_amount_cents" }],
      // The direction is the amount's sign; 記帳日 is today's for a month already closed; not every 原因 is a 調整's
      ["transaction", TXN_FIELDS, { amount: "amount_cents", direction: null, txn_date: null, reason: null }],
      ["deadline", DEADLINE_FIELDS],
      ["category", COA_FIELDS],
      ["rule", RULE_FIELDS],
    ];
    const fields = forms.flatMap(([entity, form, as = {}]) =>
      Object.entries(form).flatMap(([field, { label }]) => {
        const column = field in as ? as[field] : field;
        return column ? [{ entity, column, onForm: [say("{name}：{value}", { name: label, value: "x" })] }] : [];
      }),
    );
    expect(fields.map(({ entity, column }) => [entity, column, changeLines(stored(entity, null, { [column]: "x" }))])).toEqual(fields.map((f) => [f.entity, f.column, f.onForm]));
  });

  it("a field on one side only reads as its value; a time in Mountain time; a kept file's path in full", () => {
    expect(changeLines(stored("rule", { active: true }, { active: false, from: "GL code 對照" }))).toEqual(["啟用：是 → 否", "來源：GL code 對照"]);
    expect(changeLines(stored("deadline", { done_at: null }, { done_at: "2026-01-10T19:00:00.000Z" }))).toEqual(["完成時間：（空） → 2026-01-10 12:00"]);
    const kept = "receipts-deleted/2026/01JABCDEFGHJKMNPQRSTVWXYZ0/01JABCDEFGHJKMNPQRSTVWXYZ1.pdf";
    expect(changeLines(stored("transaction", { receipt: "rc1", filename: "invoice.pdf", sha256: "ab".repeat(32), kept_at: kept }, null))).toEqual(["檔案：invoice.pdf", `檔案保留在：${kept}`]);
    expect(changeLines(stored("transaction", { category_code: "6200" }, { category_code: "6210", reason: "記錯科目", entries: ["t1", "t2"] }))).toEqual(["分類：6200 → 6210", "原因：記錯科目"]);
  });

  it("a value reads in full; a list asks for short values, and a file's path is never cut", () => {
    const note = "x".repeat(500);
    const kept = `receipts-deleted/2026/${"t".repeat(80)}/r1.pdf`;
    const entry = stored("transaction", { note: null, kept_at: null }, { note, kept_at: kept });
    expect(changeLines(entry)).toEqual([`備註：（空） → ${note}`, `檔案保留在：（空） → ${kept}`]);
    expect(changeLines(entry, { short: true })).toEqual([`備註：（空） → ${"x".repeat(60)}…`, `檔案保留在：（空） → ${kept}`]);
  });

  it("an old entry still reads: keys no writer records today, an entity it does not know, JSON it cannot read", () => {
    expect(changeLines(stored("rule", null, { match_field: "payee", match_value: "GITHUB", min: 1000, retired_key: 1 }))).toEqual(["比對欄位：payee", "比對文字：GITHUB", "金額下限（美分）：1000", "retired_key：1"]);
    expect(changeLines(stored("gadget", { colour: "red" }, { colour: "blue" }))).toEqual(["colour：red → blue"]);
    expect(changeLines({ entity: "rule", before_json: "not json", after_json: "[1]" })).toEqual([]);
    expect(changeLines(stored("period", null, null))).toEqual([]);
  });
});

describe("a guarded, audited change", () => {
  const deadline = () => addCustomDeadline(db(), { title: "Example filing", due_date: "2026-04-15", note: null, repeat_months: 0 }, "2026-03-01");
  const complete = (id: string, at: string) =>
    guardedChange(db(), {
      entity: "deadline",
      id,
      guard: "done_at IS NULL",
      set: "done_at = ?",
      setBinds: [at],
      audit: { actor: "user", action: "complete", before: { fromRow: ["done_at"] }, after: { done_at: at } },
    });
  const entries = async (id: string, action: string) =>
    (await auditHistory(db(), "deadline", id)).filter((r) => r.action === action).map((r) => [r.before_json, r.after_json]);

  it("writes the row and its audit entry, which reads the row as it was before the change", async () => {
    const id = await deadline();
    const g = complete(id, "2026-03-02T00:00:00Z");
    expect(g.changed(await db().batch(g.statements))).toBe(true);
    expect(await one("SELECT done_at FROM deadlines WHERE id = ?", id)).toEqual({ done_at: "2026-03-02T00:00:00Z" });
    expect(await entries(id, "complete")).toEqual([['{"done_at":null}', '{"done_at":"2026-03-02T00:00:00Z"}']]);
  });

  it("on a stale starting state writes nothing, no audit entry either, and says so", async () => {
    const id = await deadline();
    const first = complete(id, "2026-03-02T00:00:00Z");
    const second = complete(id, "2026-03-03T00:00:00Z"); // decided on the same state, before the first ran
    expect(first.changed(await db().batch(first.statements))).toBe(true);
    expect(second.changed(await db().batch(second.statements))).toBe(false);
    expect(await one("SELECT done_at FROM deadlines WHERE id = ?", id)).toEqual({ done_at: "2026-03-02T00:00:00Z" });
    expect(await entries(id, "complete")).toHaveLength(1);
  });

  it("a caller's statement after it can run only when the row changed (CHANGED_SQL)", async () => {
    const id = await deadline();
    const follow = () => db().prepare(`UPDATE deadlines SET note = COALESCE(note, '') || 'x' WHERE id = ? AND ${CHANGED_SQL}`).bind(id);
    const a = complete(id, "2026-03-02T00:00:00Z");
    const b = complete(id, "2026-03-03T00:00:00Z");
    expect(a.changed(await db().batch([...a.statements, follow()]))).toBe(true);
    expect(b.changed(await db().batch([...b.statements, follow()]))).toBe(false);
    expect(await one("SELECT note FROM deadlines WHERE id = ?", id)).toEqual({ note: "x" });
  });

  it("reads fields under their own names from named columns, takes several entries and statements that run before the change, and deletes", async () => {
    const t = await upsertSourceTxn(db(), src());
    const g = guardedChange(db(), {
      entity: "transaction",
      id: t.id,
      guard: "classified_by IS ?",
      binds: [null],
      set: "note = ?",
      setBinds: ["Example note"],
      audit: [
        { actor: "system", action: "classify", before: { fromRow: { by: "classified_by", note: "note" } }, after: { note: "Example note" } },
        { actor: "user", action: "reclassify", after: { hint: "Example hint" } },
      ],
    });
    expect(g.changed(await db().batch(g.statements))).toBe(true);
    const h = await auditHistory(db(), "transaction", t.id);
    expect(h.filter((r) => r.action !== "create").map((r) => [r.action, r.before_json, r.after_json]).reverse()).toEqual([
      ["classify", '{"by":null,"note":null}', '{"note":"Example note"}'],
      ["reclassify", null, '{"hint":"Example hint"}'],
    ]);

    const id = await deadline();
    const gone = guardedChange(db(), {
      entity: "deadline",
      id,
      guard: "kind = 'custom'",
      before: [db().prepare("UPDATE deadlines SET note = 'seen' WHERE id = ? AND kind = 'custom'").bind(id)],
      set: null,
      audit: { actor: "user", action: "delete", before: { fromRow: ["title", "note"] } },
    });
    expect(gone.changed(await db().batch(gone.statements))).toBe(true);
    expect(await one("SELECT id FROM deadlines WHERE id = ?", id)).toBeNull();
    // The entry read the row before anything in the batch changed it
    expect(await entries(id, "delete")).toEqual([['{"title":"Example filing","note":null}', null]]);
  });

  it("never deletes a 交易: it does not compile, and it throws", () => {
    // @ts-expect-error a 交易's change is an UPDATE
    const del = () => guardedChange(db(), { entity: "transaction", id: "t1", guard: "1", set: null, audit: { actor: "system", action: "void" } });
    expect(del).toThrow("a transaction never is");
  });
});

describe("a change to a row as it was read, and its one answer", () => {
  const read = async () => (await one<Category>("SELECT * FROM categories WHERE code = '6200'"))!;
  const rename = (row: Category, name: string, description = row.description) =>
    asReadChange(db(), { entity: "category", id: "6200", read: row, holds: ["name", "description", "active"], next: { name, description }, audit: { actor: "user", action: "update", after: { kind: "expense" } } });
  /** A statement of the caller's: it may commit only with the change. */
  const follow = () => db().prepare(`UPDATE categories SET sort_order = sort_order + 1 WHERE code = '6100' AND ${CHANGED_SQL}`);
  const sortOf6100 = async () => (await one<{ sort_order: number }>("SELECT sort_order FROM categories WHERE code = '6100'"))!.sort_order;
  const entries = async () => (await auditHistory(db(), "category", "6200")).map((r) => [r.before_json, r.after_json]);

  it("changed: sets only what differs from the row as read, and records only that, before and after", async () => {
    const row = await read();
    expect(await commitChange(db(), rename(row, "Example name"))).toBe("changed");
    expect((await read()).name).toBe("Example name");
    expect(await entries()).toEqual([[JSON.stringify({ name: row.name }), JSON.stringify({ name: "Example name", kind: "expense" })]]);
  });

  it("nothing to change: every value is as read; nothing is written, and with statements of the caller's it is refused", async () => {
    const row = await read();
    expect(rename(row, row.name).statements).toEqual([]);
    expect(await commitChange(db(), rename(row, row.name))).toBe("nothing_to_change");
    const sort = await sortOf6100();
    await expect(commitChange(db(), rename(row, row.name), { commitWith: [follow()] })).rejects.toMatchObject({ status: 409, message: "這個會計科目已經是這樣了，沒有變更" });
    expect([await entries(), await sortOf6100()]).toEqual([[], sort]);
  });

  it("changed meanwhile: a column it holds is no longer as read; nothing is written, not the caller's statements either", async () => {
    const row = await read();
    expect(await commitChange(db(), rename(row, "First"))).toBe("changed");
    // Decided on the row as it was before the first change
    expect(await commitChange(db(), rename(row, "Second"))).toBe("changed_meanwhile");
    await expect(commitChange(db(), rename(row, "Second"), { refuseMeanwhile: true })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("這個會計科目剛剛有變動") });
    const sort = await sortOf6100();
    await expect(commitChange(db(), rename(row, "Second"), { commitWith: [follow()] })).rejects.toMatchObject({ status: 409 });
    expect([(await read()).name, await entries(), await sortOf6100()]).toEqual(["First", [expect.anything()], sort]);
  });

  it("a column it holds but does not set still guards it; the caller's statements commit with the change", async () => {
    const row = await read();
    await db().prepare("UPDATE categories SET active = 0 WHERE code = '6200'").run();
    expect(await commitChange(db(), rename(row, "Example name"))).toBe("changed_meanwhile");
    const fresh = await read();
    const sort = await sortOf6100();
    expect(await commitChange(db(), rename(fresh, "Example name"), { commitWith: [follow()] })).toBe("changed");
    expect([(await read()).name, await sortOf6100()]).toEqual(["Example name", sort + 1]);
  });
});
