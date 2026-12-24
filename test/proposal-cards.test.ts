// A 提案 card rendered alone: each kind's card from the registry, in the one shell.
import { describe, expect, it } from "vitest";
import type { Category } from "../src/categories";
import { CARD_FIELDS, PROPOSAL_KINDS, type Proposal, type ProposalKind, type ProposalNow, type ProposalRow } from "../src/command/proposals";
import { say } from "../src/i18n";
import { ProposalCard } from "../src/pages/command";

const cats = [
  { code: "6200", name: "軟體與雲端服務", kind: "expense", active: 1 },
  { code: "6210", name: "AI 服務", kind: "expense", active: 1 },
] as Category[];
const row = (data: Proposal, status: ProposalRow["status"] = "open"): ProposalRow => ({
  id: "x1", conversation_id: "c1", turn_id: "t1", label: data.label, kind: data.kind, data, status, result_id: null,
});
/** The card's HTML: a JSX node renders itself with toString */
const render = async (p: ProposalRow, now?: ProposalNow) => ((await ProposalCard({ p, now, cats })) as { toString(): string }).toString();

const RULE = {
  payee_type: "equals", payee_value: "EXAMPLE SAAS", desc_type: null, desc_value: null, gl_code: null, txn_kind: null, counterparty_id: null, card_id: null,
  stripe_product_id: null, direction: "out", amount_min_cents: null, amount_max_cents: null, priority: 100, category_code: "6200", auto_confirm: 1,
} as const;
/** One 提案 of every kind, as stored. */
const EVERY: { [K in ProposalKind]: Extract<Proposal, { kind: K }> } = {
  owner_paid: { kind: "owner_paid", label: "P1", account_id: "owner_paid", txn_date: "2026-03-01", amount_cents: 9600, payee: "Example Shop", category_code: "6200", description: null, file: null },
  category: { kind: "category", label: "P1", txn_id: "t", from_code: "6200", category_code: "6210", reason: "AI" },
  reminder_add: { kind: "reminder_add", label: "P1", title: "Example renewal", due_date: "2026-05-01", repeat_months: 12, category: "renewal", note: null },
  reminder_complete: { kind: "reminder_complete", label: "P1", deadline_id: "d", title: "Example filing" },
  reminder_reopen: { kind: "reminder_reopen", label: "P1", deadline_id: "d", title: "Example filing" },
  reminder_extend: { kind: "reminder_extend", label: "P1", deadline_id: "d", title: "Example filing" },
  reminder_category: { kind: "reminder_category", label: "P1", deadline_id: "d", title: "Example filing", category: "tax" },
  coa_add: { kind: "coa_add", label: "P1", code: "6230", type: "expense", name: "Example courses", description: "Courses", irs_ref: null, always_review: false },
  coa_edit: { kind: "coa_edit", label: "P1", code: "6200", name_was: "軟體與雲端服務", changes: { sort_order: 5 } },
  rule_add: { kind: "rule_add", label: "P1", rule: RULE },
  rule_edit: { kind: "rule_edit", label: "P1", rule_id: "r", was: "對象等於「EXAMPLE」", changes: { priority: 5 } },
  rule_enable: { kind: "rule_enable", label: "P1", rule_id: "r", was: "對象等於「EXAMPLE」" },
  rule_disable: { kind: "rule_disable", label: "P1", rule_id: "r", was: "對象等於「EXAMPLE」" },
  rule_gl: { kind: "rule_gl", label: "P1", gl_code: "6200 - Software", category_code: null },
  txn_confirm: { kind: "txn_confirm", label: "P1", txn_id: "t", was: "2026-03-10 Example Host -$24.00" },
  txn_edit: { kind: "txn_edit", label: "P1", txn_id: "t", was: "2026-03-10 Example Host -$24.00", note: "renewal" },
  txn_reclassify: { kind: "txn_reclassify", label: "P1", txn_id: "t", was: "2026-03-10 Example Host -$24.00" },
  receipt: { kind: "receipt", label: "P1", txn_id: "t", was: "2026-03-10 Example Host -$24.00", file: 1 },
};

describe("提案 cards", () => {
  it("every kind's decided card says what it was, by its own card", async () => {
    const titles = Object.fromEntries(await Promise.all(Object.values(EVERY).map(async (d) => [d.kind, (await render(row(d, "confirmed"))).match(/<span>P1 · (.*?)<\/span>/)?.[1]])));
    expect(titles).toEqual({
      owner_paid: "股東代墊 Example Shop $96.00",
      category: "改分類 → 6210 AI 服務",
      reminder_add: "新增提醒事項「Example renewal」",
      reminder_complete: "完成提醒事項「Example filing」",
      reminder_reopen: "提醒事項改回未完成「Example filing」",
      reminder_extend: "提醒事項延期「Example filing」",
      reminder_category: "提醒事項改類別「Example filing」→ 報稅",
      coa_add: "新增會計科目 6230 Example courses",
      coa_edit: "修改會計科目 6200 軟體與雲端服務",
      rule_add: "新增規則「對象等於「EXAMPLE SAAS」，且 方向是流出」→ 6200 軟體與雲端服務",
      rule_edit: "修改規則「對象等於「EXAMPLE」」",
      rule_enable: "啟用規則「對象等於「EXAMPLE」」",
      rule_disable: "停用規則「對象等於「EXAMPLE」」",
      rule_gl: "GL code 對照「6200 - Software」→ 不對照",
      txn_confirm: "確認交易 2026-03-10 Example Host -$24.00",
      txn_edit: "修改交易備註 2026-03-10 Example Host -$24.00",
      txn_reclassify: "請 AI 重新分類 2026-03-10 Example Host -$24.00",
      receipt: "附收據 檔案 1 → 2026-03-10 Example Host -$24.00",
    });
    for (const [kind, title] of Object.entries(titles)) expect(title, kind).toContain(say(PROPOSAL_KINDS[kind as ProposalKind].name));
  });

  it("an open card is its kind's body in the one shell: title, the fields its confirmation reads, warnings, its button and 不要", async () => {
    const d = EVERY.category;
    const html = await render(row(d), { kind: "category", data: d, warnings: ["月份已關帳"], txn: null, adjust: "月份已關帳，會在今天記一對調整" });
    expect(html).toContain('hx-post="/command/proposals/x1/confirm"');
    expect(html).toContain("<span>P1 · 改分類</span>");
    expect(html).toContain(`name="${CARD_FIELDS.category_code}"`);
    // A 調整 needs its reason; an edit takes one
    const reason = (page: string) => new RegExp(`<input[^>]*name="${CARD_FIELDS.reason}" value="AI"[^>]*>`).exec(page)?.[0];
    expect(reason(html)).toMatch(/ maxlength="500".* required/);
    expect(reason(await render(row(d), { kind: "category", data: d, warnings: [], txn: null, adjust: null }))).not.toContain("required");
    expect(html).toContain("調整原因（月份已關帳，會在今天記一對調整）");
    expect(html).toContain('<span class="chip warn">注意</span>月份已關帳');
    expect(html).toContain('<button type="submit">確認修改</button>');
    expect(html).toContain('formaction="/command/proposals/x1/dismiss" formnovalidate');

    const r = EVERY.reminder_category;
    const change = await render(row(r), { kind: "reminder_category", data: r, warnings: [], deadline: null, would: "類別從「續約」改成「報稅」" });
    expect(change).toContain(`name="${CARD_FIELDS.category}"`);
    expect(change).toContain("確認後：類別從「續約」改成「報稅」");
    expect(change).toContain('<button type="submit">確認</button>');
  });

  it("the 會計科目 and 提醒事項 cards use their pages' own fields", async () => {
    const coa = await render(row(EVERY.coa_add), { kind: "coa_add", data: EVERY.coa_add, warnings: [] });
    for (const name of ["kind", "code", "name", "description", "irs_ref", "sort_order", "always_review"]) expect(coa, name).toContain(`name="${name}"`);
    expect(coa).toContain('maxlength="50"');
    const reminder = await render(row(EVERY.reminder_add), { kind: "reminder_add", data: EVERY.reminder_add, warnings: [] });
    for (const name of ["title", "due_date", "category", "repeat_months", "note"]) expect(reminder, name).toContain(`name="${name}"`);
    expect(reminder).toContain('<button type="submit">確認新增</button>');
  });
});
