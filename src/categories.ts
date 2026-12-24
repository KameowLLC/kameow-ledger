// The 會計科目: reading them, and changing them. A code and its kind cannot change once created: that would change
// the numbers of past reports. The 會計科目 page and the AI 指令's 提案 (新增, 修改) write through here, with the same
// checks; a 提案's card asks them first (`newCategoryProblem`, `categoryEditProblem`).
// The ones the ledger starts with have a name and a 說明 in every language (src/i18n.ts), stored in Chinese: what reads a
// 會計科目 here gets them in the language of now. The owner's own read as they wrote them, also when a word of theirs is a
// text of ours (stored()).
import { inLang, lang, listOf, msg, said, stored, type Lang, type Message } from "./i18n";
import { describeRule, ruleChoices } from "./rule-conditions";
import { activeRulesUsing } from "./rules";
import { LedgerError, allOf } from "./lib/errors";
import { choiceField, numberField, readForm, readParts, str, textField, type Form } from "./lib/form";
import { asReadChange, auditEntry, commitChange, newRows, type Actor, type CommitWith } from "./lib/audit";
import { MARKET_VALUE_CHANGE, OWNER_5472, REFUNDS, UNCATEGORIZED } from "./category-roles";
import { SYSTEM_ASSIGNED } from "./classify/fixed";

/** A row of `categories`. */
export interface Category {
  code: string;
  name: string;
  kind: "income" | "expense" | "asset" | "equity" | "transfer" | "suspense";
  irs_ref: string | null;
  description: string;
  always_review: number;
  is_5472: number;
  active: number;
  sort_order: number;
}

/** A 會計科目 to read: its texts in the language of now, and as the database has them (`texts`), in no language */
export interface CategoryInWords extends Category {
  texts: Pick<Category, "name" | "description" | "irs_ref">;
}
const inWords = (c: Category): CategoryInWords => ({
  ...c, name: said(c.name), description: said(c.description), irs_ref: c.irs_ref && said(c.irs_ref), texts: { name: c.name, description: c.description, irs_ref: c.irs_ref },
});

/** The 會計科目 in their display order; only the active ones when asked. */
export async function getCategories(db: D1Database, onlyActive = false): Promise<CategoryInWords[]> {
  const { results } = await db.prepare(`SELECT * FROM categories ${onlyActive ? "WHERE active = 1" : ""} ORDER BY sort_order`).all<Category>();
  return results.map(inWords);
}

/**
 * Why a 會計科目 can never be deactivated, or null when nothing about the 會計科目 itself forbids it (active rules
 * that still use it are checked on save). Two kinds are protected: the ones the 分類 engine files transactions under
 * on its own (`SYSTEM_ASSIGNED`, derived from the 固定對應 tables), and the 股東往來 ones the Form 5472 summary reads
 * (is_5472). The save refuses with this and the 會計科目 page uses it to decide whether to offer 停用, so the two
 * cannot disagree.
 */
export function deactivationBlocker(c: Pick<Category, "code" | "is_5472">): LedgerError | null {
  if (SYSTEM_ASSIGNED.has(c.code)) return new LedgerError(msg("{code} 是系統會自動用到的分類，不能停用", { code: c.code }));
  if (c.is_5472) return new LedgerError(msg("{code} 是股東往來（Form 5472）的分類，不能停用", { code: c.code }));
  return null;
}

/**
 * The normal side of a 會計科目's balance: assets and expenses are debit, equity and income are credit. Contra
 * 會計科目 are the other way round: 股東提領 and 代墊款還款 reduce equity, 退款與折讓 reduces income. 內部轉帳 and
 * 待分類 only pass through, and 投資市值變動 goes either way, so none of them has a normal side.
 */
const CONTRA = new Set<string>([OWNER_5472.distribution, OWNER_5472.reimbursement, REFUNDS]);
const NO_SIDE = new Set<string>([MARKET_VALUE_CHANGE]);
export function normalSide(c: Pick<Category, "code" | "kind">): "debit" | "credit" | null {
  if (NO_SIDE.has(c.code) || c.kind === "transfer" || c.kind === "suspense") return null;
  const debit = c.kind === "asset" || c.kind === "expense";
  return debit !== CONTRA.has(c.code) ? "debit" : "credit";
}

/** The kinds that can be added, and what their codes start with. 股東往來 (Form 5472) and 轉帳 are fixed. */
export const NEW_KINDS: Record<"income" | "expense" | "asset", { label: Message; pattern: RegExp; hint: Message }> = {
  income: { label: msg("收入"), pattern: /^4\d{3}$/, hint: msg("4 開頭") },
  expense: { label: msg("費用##類型"), pattern: /^[5-7]\d{3}$/, hint: msg("5、6、7 開頭") },
  asset: { label: msg("資本支出（資產）"), pattern: /^1\d{3}$/, hint: msg("1 開頭") },
};

export type NewKind = keyof typeof NEW_KINDS;

/** Where a new 會計科目 is listed unless the form says otherwise (after the ones the system comes with). */
export const NEW_SORT_ORDER = 500;

export interface CategoryEdit {
  name: string;
  description: string;
  irs_ref: string | null;
  always_review: boolean;
  active: boolean;
  sort_order: number;
}
/**
 * The same from a form, with the language that was drawn in, which may not be the one of now: a text left as the form
 * showed it is no change. Without it, the language of now.
 */
export type CategoryForm = CategoryEdit & { drawn_in?: Lang };

/** A 會計科目's fields besides its checkboxes, by name: the page's forms, `updateCategory`, `createCategory` and the AI's 提案 take them from here. */
export const COA_FIELDS = {
  name: textField("名稱", 50, { required: true }),
  description: textField("說明", 500, { required: true }),
  irs_ref: textField("IRS 對應", 100),
  sort_order: numberField("排序", { min: 0, max: 9999, empty: NEW_SORT_ORDER }),
};
const NEW_KIND = choiceField("類型", Object.keys(NEW_KINDS) as NewKind[]);

/** Why a new 會計科目 cannot have 代碼 `code` and 類型 `kind`, or null: the 類型 says how its 代碼 starts. */
function codeProblem(code: string, kind: string): LedgerError | null {
  if (!NEW_KIND.has(kind)) return NEW_KIND.problem(kind);
  const k = NEW_KINDS[kind];
  return k.pattern.test(code) ? null : new LedgerError(msg("{kind}的代碼要是 4 位數、{hint}", { kind: k.label, hint: k.hint }));
}

/** The fields every 會計科目 form has, new or edited. Throws LedgerError on a value one cannot take. */
export function categoryFromForm(b: Form): CategoryForm {
  const v = readForm(b, COA_FIELDS);
  return { ...v, irs_ref: v.irs_ref || null, always_review: !!b.always_review, active: !!b.active, drawn_in: (str(b.drawn_in) || undefined) as Lang | undefined };
}

/** The form of a new 會計科目: its 代碼 and 類型 too. A new one is always active. */
export function newCategoryFromForm(b: Form): { code: string; kind: NewKind; edit: CategoryEdit } {
  const code = str(b.code);
  const [kind, edit] = readParts(
    () => {
      const problem = codeProblem(code, str(b.kind));
      if (problem) throw problem;
      return str(b.kind) as NewKind;
    },
    () => categoryFromForm(b),
  );
  return { code, kind, edit: { ...edit, active: true } };
}

/** Why these fields cannot be saved, or null: what `COA_FIELDS` says of each. */
const fieldProblem = (e: CategoryEdit): LedgerError | null =>
  allOf([COA_FIELDS.name.problem(e.name), COA_FIELDS.description.problem(e.description), COA_FIELDS.irs_ref.problem(e.irs_ref), COA_FIELDS.sort_order.problem(e.sort_order)]);

/** The fields of a 會計科目 as its edit form starts. */
export const editOf = (c: Category): CategoryEdit => ({
  name: c.name, description: c.description, irs_ref: c.irs_ref, always_review: !!c.always_review, active: !!c.active, sort_order: c.sort_order,
});

/** What the owner decides on when they edit a 會計科目: its fields as the database has them, the same in every language. */
export const categoryShown = (c: CategoryInWords) => ({ ...editOf(c), ...c.texts });

/** `e` as it is saved: text trimmed, an empty IRS 對應 as none. */
const tidy = (e: CategoryEdit): CategoryEdit => ({ ...e, name: e.name.trim(), description: e.description.trim(), irs_ref: e.irs_ref?.trim() || null });

/** The columns a 會計科目's edit sets, and holds as read. */
const EDITED = ["name", "description", "irs_ref", "always_review", "active", "sort_order"] as const satisfies (keyof Category)[];

const row = (e: CategoryEdit): Pick<Category, (typeof EDITED)[number]> => {
  const t = tidy(e);
  return { name: t.name, description: t.description, irs_ref: t.irs_ref, always_review: t.always_review ? 1 : 0, active: t.active ? 1 : 0, sort_order: t.sort_order };
};

/**
 * `e` as the database has it: a text left as its form showed it stays as it is there (`before`), the rest is the owner's,
 * also when it is what the program calls the 會計科目 in another language.
 */
function asStored(e: CategoryForm, before?: Category): ReturnType<typeof row> {
  const r = row(e);
  const text = (now: string, was?: string | null) => (was && inLang(e.drawn_in ?? lang(), () => said(was)) === now ? was : stored(now));
  return { ...r, name: text(r.name, before?.name), description: text(r.description, before?.description), irs_ref: r.irs_ref && text(r.irs_ref, before?.irs_ref) };
}

/** The fields saving `e` over 會計科目 `before` would change, as saved; empty when it would change nothing. */
export function categoryChanges(before: CategoryInWords, e: CategoryForm): Partial<CategoryEdit> {
  const is: Category = { ...before, ...before.texts };
  const after = asStored(e, is);
  const t = tidy(e);
  return Object.fromEntries((Object.keys(after) as (keyof typeof after)[]).filter((k) => is[k] !== after[k]).map((k) => [k, t[k]]));
}

/**
 * Why `e` cannot be saved over 會計科目 `before` now, or null: the checks `updateCategory` runs. The AI 指令's 提案
 * card shows the same, so the two cannot disagree.
 */
export async function categoryEditProblem(db: D1Database, before: Category, e: CategoryEdit): Promise<LedgerError | null> {
  const wrong = fieldProblem(e);
  if (wrong) return wrong;
  if (!e.active && before.active) {
    const blocker = deactivationBlocker(before);
    if (blocker) return blocker;
    const rules = await activeRulesUsing(db, before.code);
    if (rules.length) {
      const choices = await ruleChoices(db);
      return new LedgerError(msg("還有 {n} 條啟用中的規則用這個分類（{rules}），先停用或改掉規則", { n: rules.length, rules: listOf(rules.slice(0, 3).map((r) => describeRule(r, choices)), "；") }));
    }
  }
  if (before.code === UNCATEGORIZED && !e.always_review) return new LedgerError("待分類一定要人工確認");
  return null;
}

const storedCategory = (db: D1Database, code: string): Promise<Category | null> =>
  db.prepare("SELECT * FROM categories WHERE code = ?").bind(code).first<Category>();

export async function getCategory(db: D1Database, code: string): Promise<CategoryInWords | null> {
  const c = await storedCategory(db, code);
  return c && inWords(c);
}

/**
 * Saves the fields of a 會計科目; false when they are as they were, and nothing is written (refused, with statements of
 * the caller's: `commitChange`). Written only if the 會計科目 is still as it was read, and as the owner saw it
 * (`decidedOn`): one edited meanwhile (another tab, a 提案) is refused (409) with nothing written.
 */
export async function updateCategory(db: D1Database, code: string, e: CategoryForm, actor: Actor = "user", opts: CommitWith = {}): Promise<boolean> {
  const before = await storedCategory(db, code);
  if (!before) throw new LedgerError("找不到這個分類", 404);
  const problem = await categoryEditProblem(db, before, e);
  if (problem) throw problem;
  const g = asReadChange(db, { entity: "category", id: code, read: before, shows: { ...editOf(before) }, holds: EDITED, next: asStored(e, before), audit: { actor, action: "update" } });
  return (await commitChange(db, g, { ...opts, refuseMeanwhile: true })) === "changed";
}

/** Why 會計科目 `code` of `kind` cannot be created with `e` now, or null: the checks `createCategory` runs. */
export const newCategoryProblem = async (db: D1Database, code: string, kind: string, e: CategoryEdit): Promise<LedgerError | null> =>
  allOf([codeProblem(code, kind), fieldProblem(e), (await storedCategory(db, code)) ? new LedgerError(msg("代碼 {code} 已經有了", { code }), 409) : null]);

export async function createCategory(db: D1Database, code: string, kind: NewKind, e: CategoryEdit, actor: Actor = "user", opts: CommitWith = {}): Promise<void> {
  const problem = await newCategoryProblem(db, code, kind, e);
  if (problem) throw problem;
  const r = asStored({ ...e, active: true });
  try {
    await commitChange(
      db,
      newRows("category", [
        db.prepare("INSERT INTO categories (code, name, kind, irs_ref, description, always_review, is_5472, active, sort_order) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?)")
          .bind(code, r.name, kind, r.irs_ref, r.description, r.always_review, r.sort_order),
        auditEntry(db, { actor, action: "create", entity: "category", id: code, after: { kind, ...r } }),
      ]),
      opts,
    );
  } catch (e) {
    // Created by another request since the check above (two tabs at once): the same refusal, not a database error
    if (e instanceof Error && e.message.includes("UNIQUE constraint failed: categories.code")) throw new LedgerError(msg("代碼 {code} 已經有了", { code }), 409);
    throw e;
  }
}

/** How many posted 交易 each 會計科目 has, for the 會計科目 page (one without any is not in it). */
export async function postedCountByCategory(db: D1Database): Promise<Map<string, number>> {
  const { results } = await db.prepare("SELECT category_code AS code, COUNT(*) AS n FROM transactions WHERE status = 'posted' GROUP BY 1").all<{ code: string; n: number }>();
  return new Map(results.map((u) => [u.code, u.n]));
}
