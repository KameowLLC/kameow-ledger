// The 會計科目: reading them, and changing them. A code and its kind cannot change once created: that would change
// the numbers of past reports. The 會計科目 page and the AI 指令's 提案 (新增, 修改) write through here, with the same
// checks; a 提案's card asks them first (`newCategoryProblem`, `categoryEditProblem`).
import { describeRule, ruleChoices } from "./rule-conditions";
import { activeRulesUsing } from "./rules";
import { LedgerError } from "./lib/errors";
import { optional, str, type Form } from "./lib/form";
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

/** The 會計科目 in their display order; only the active ones when asked. */
export async function getCategories(db: D1Database, onlyActive = false): Promise<Category[]> {
  const { results } = await db.prepare(`SELECT * FROM categories ${onlyActive ? "WHERE active = 1" : ""} ORDER BY sort_order`).all<Category>();
  return results;
}

/**
 * Why a 會計科目 can never be deactivated, or null when nothing about the 會計科目 itself forbids it (active rules
 * that still use it are checked on save). Two kinds are protected: the ones the 分類 engine files transactions under
 * on its own (`SYSTEM_ASSIGNED`, derived from the 固定對應 tables), and the 股東往來 ones the Form 5472 summary reads
 * (is_5472). The save refuses with this and the 會計科目 page uses it to decide whether to offer 停用, so the two
 * cannot disagree.
 */
export function deactivationBlocker(c: Pick<Category, "code" | "is_5472">): LedgerError | null {
  if (SYSTEM_ASSIGNED.has(c.code)) return new LedgerError(`${c.code} 是系統會自動用到的分類，不能停用`);
  if (c.is_5472) return new LedgerError(`${c.code} 是股東往來（Form 5472）的分類，不能停用`);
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

/** 可以新增的類型和代碼開頭。股東往來（Form 5472）和轉帳是固定的，不開放新增。 */
export const NEW_KINDS: Record<"income" | "expense" | "asset", { label: string; pattern: RegExp; hint: string }> = {
  income: { label: "收入", pattern: /^4\d{3}$/, hint: "4 開頭" },
  expense: { label: "費用", pattern: /^[5-7]\d{3}$/, hint: "5、6、7 開頭" },
  asset: { label: "資本支出（資產）", pattern: /^1\d{3}$/, hint: "1 開頭" },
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

/** 會計科目表單（新增和修改共用的欄位）。 */
export function categoryFromForm(b: Form): CategoryEdit {
  return {
    name: str(b.name), description: str(b.description), irs_ref: optional(b.irs_ref),
    always_review: !!b.always_review, active: !!b.active, sort_order: Number(str(b.sort_order) || "0"),
  };
}

/** 新增會計科目的表單：代碼、類型和其他欄位。新增的科目一律啟用。 */
export function newCategoryFromForm(b: Form): { code: string; kind: keyof typeof NEW_KINDS; edit: CategoryEdit } {
  const kind = str(b.kind);
  if (!(kind in NEW_KINDS)) throw new LedgerError("類型不對");
  return { code: str(b.code), kind: kind as keyof typeof NEW_KINDS, edit: { ...categoryFromForm(b), active: true } };
}

/** The longest name, 說明 and IRS 對應 a 會計科目 takes, and its highest 排序: the page's form, `updateCategory` and the AI's 提案 check these. */
export const COA_LIMITS = { name: 50, description: 500, irs_ref: 100, sort_order: 9999 } as const;

/** Why these fields cannot be saved, or null: what the 會計科目 page's form asks of each. */
function textProblem(e: CategoryEdit): LedgerError | null {
  const max = COA_LIMITS;
  if (!e.name.trim() || e.name.length > max.name) return new LedgerError(`名稱要填，最多 ${max.name} 字`);
  if (!e.description.trim() || e.description.length > max.description) return new LedgerError(`說明要填，最多 ${max.description} 字（AI 會照說明分類）`);
  if ((e.irs_ref ?? "").length > max.irs_ref) return new LedgerError(`IRS 對應最多 ${max.irs_ref} 字`);
  if (!Number.isInteger(e.sort_order) || e.sort_order < 0 || e.sort_order > max.sort_order) return new LedgerError(`排序要是 0 到 ${max.sort_order} 的整數`);
  return null;
}

/** The fields of a 會計科目 as its edit form starts. */
export const editOf = (c: Category): CategoryEdit => ({
  name: c.name, description: c.description, irs_ref: c.irs_ref, always_review: !!c.always_review, active: !!c.active, sort_order: c.sort_order,
});

/** `e` as it is saved: text trimmed, an empty IRS 對應 as none. */
const tidy = (e: CategoryEdit): CategoryEdit => ({ ...e, name: e.name.trim(), description: e.description.trim(), irs_ref: e.irs_ref?.trim() || null });

/** The columns a 會計科目's edit sets, and holds as read. */
const EDITED = ["name", "description", "irs_ref", "always_review", "active", "sort_order"] as const satisfies (keyof Category)[];

const row = (e: CategoryEdit): Pick<Category, (typeof EDITED)[number]> => {
  const t = tidy(e);
  return { name: t.name, description: t.description, irs_ref: t.irs_ref, always_review: t.always_review ? 1 : 0, active: t.active ? 1 : 0, sort_order: t.sort_order };
};

/** The fields saving `e` over 會計科目 `before` would change, as saved; empty when it would change nothing. */
export function categoryChanges(before: Category, e: CategoryEdit): Partial<CategoryEdit> {
  const after = row(e);
  const t = tidy(e);
  return Object.fromEntries((Object.keys(after) as (keyof typeof after)[]).filter((k) => before[k] !== after[k]).map((k) => [k, t[k]]));
}

/**
 * Why `e` cannot be saved over 會計科目 `before` now, or null: the checks `updateCategory` runs. The AI 指令's 提案
 * card shows the same, so the two cannot disagree.
 */
export async function categoryEditProblem(db: D1Database, before: Category, e: CategoryEdit): Promise<LedgerError | null> {
  const text = textProblem(e);
  if (text) return text;
  if (!e.active && before.active) {
    const blocker = deactivationBlocker(before);
    if (blocker) return blocker;
    const rules = await activeRulesUsing(db, before.code);
    if (rules.length) {
      const choices = await ruleChoices(db);
      return new LedgerError(`還有 ${rules.length} 條啟用中的規則用這個分類（${rules.slice(0, 3).map((r) => describeRule(r, choices)).join("；")}），先停用或改掉規則`);
    }
  }
  if (before.code === UNCATEGORIZED && !e.always_review) return new LedgerError("待分類一定要人工確認");
  return null;
}

export const getCategory = (db: D1Database, code: string): Promise<Category | null> =>
  db.prepare("SELECT * FROM categories WHERE code = ?").bind(code).first<Category>();

/**
 * Saves the fields of a 會計科目; false when they are as they were, and nothing is written (refused, with statements of
 * the caller's: `commitChange`). Written only if the 會計科目 is still as it was read: one edited meanwhile (another
 * tab, a 提案) is refused (409) with nothing written.
 */
export async function updateCategory(db: D1Database, code: string, e: CategoryEdit, actor: Actor = "user", opts: CommitWith = {}): Promise<boolean> {
  const before = await getCategory(db, code);
  if (!before) throw new LedgerError("找不到這個分類", 404);
  const problem = await categoryEditProblem(db, before, e);
  if (problem) throw problem;
  const g = asReadChange(db, { entity: "category", id: code, read: before, holds: EDITED, next: row(e), audit: { actor, action: "update" } });
  return (await commitChange(db, g, { ...opts, refuseMeanwhile: true })) === "changed";
}

/** Why 會計科目 `code` of `kind` cannot be created with `e` now, or null: the checks `createCategory` runs. */
export async function newCategoryProblem(db: D1Database, code: string, kind: string, e: CategoryEdit): Promise<LedgerError | null> {
  if (!Object.hasOwn(NEW_KINDS, kind)) return new LedgerError("類型不對");
  const k = NEW_KINDS[kind as keyof typeof NEW_KINDS];
  if (!k.pattern.test(code)) return new LedgerError(`${k.label}的代碼要是 4 位數、${k.hint}`);
  const text = textProblem(e);
  if (text) return text;
  if (await getCategory(db, code)) return new LedgerError(`代碼 ${code} 已經有了`, 409);
  return null;
}

export async function createCategory(db: D1Database, code: string, kind: keyof typeof NEW_KINDS, e: CategoryEdit, actor: Actor = "user", opts: CommitWith = {}): Promise<void> {
  const problem = await newCategoryProblem(db, code, kind, e);
  if (problem) throw problem;
  const r = row({ ...e, active: true });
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
    if (e instanceof Error && e.message.includes("UNIQUE constraint failed: categories.code")) throw new LedgerError(`代碼 ${code} 已經有了`, 409);
    throw e;
  }
}

/** 每個科目有幾筆已入帳的交易（會計科目頁用；沒有交易的科目不在裡面）。 */
export async function postedCountByCategory(db: D1Database): Promise<Map<string, number>> {
  const { results } = await db.prepare("SELECT category_code AS code, COUNT(*) AS n FROM transactions WHERE status = 'posted' GROUP BY 1").all<{ code: string; n: number }>();
  return new Map(results.map((u) => [u.code, u.n]));
}
