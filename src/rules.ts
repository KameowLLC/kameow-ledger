// 規則: reading, writing and matching them. Create, edit, delete, activate and deactivate, the GL code 對照 and the
// 待確認 page's 「這個對象以後都這樣分」: validation, the 會計科目 check, the audit entry and re-applying to the
// transactions still awaiting confirmation all happen here; the routes and the AI 指令's 規則 提案 only read the form.
// A caller's own statements (`commitWith`: the AI 指令 claims its 提案 there) go in the same batch as the write.
// Matching: activeRules answers which 規則 applies to a transaction (the order they are matched in is kept here), and
// recordHit counts it. What each condition is: src/rule-conditions.ts.
import { UNCATEGORIZED } from "./category-roles";
import { reapplyRules } from "./classify/engine";
import type { Label } from "./i18n";
import { asReadChange, auditEntry, commitChange, guardedChange, newRows, type CommitWith } from "./lib/audit";
import { LedgerError, allOf } from "./lib/errors";
import { numberField, pickField, readForm, readParts, type Form } from "./lib/form";
import { nowIso, ulid } from "./lib/util";
import {
  NO_CONDITIONS, conditionsForm, conditionsFromForm, conditionsMatch, conditionsProblem, onlyCondition, ruleFacts, sameConditions, sameValue, type Matchable, type RuleConditions,
  type RuleFacts,
} from "./rule-conditions";

/** A 規則: it applies when every condition it sets holds. Its conditions are described in src/rule-conditions.ts. */
export interface Rule extends RuleConditions {
  id: string;
  priority: number;
  category_code: string;
  auto_confirm: number;
  active: number;
  hit_count: number;
  created_at: string;
}

/** What can be set on a 規則 (not its id, hit count, creation time or whether it is active). */
export type RuleInput = RuleConditions & Pick<Rule, "priority" | "category_code" | "auto_confirm">;
const COLS = ["priority", ...(Object.keys(NO_CONDITIONS) as (keyof RuleConditions)[]), "category_code", "auto_confirm"] satisfies (keyof RuleInput)[];
const pick = (r: RuleInput): RuleInput => Object.fromEntries(COLS.map((k) => [k, r[k]])) as RuleInput;
/** What a page shows of a 規則 the owner decides on (`shown` of a `Send`). */
export const ruleShown = (r: Rule) => ({ ...pick(r), active: r.active });

/** GL code 對照 come after ordinary 規則: a 規則 about a particular payee is the better guess. */
export const GL_RULE_PRIORITY = 200;

/**
 * A GL code 對照 is a 規則 whose only condition is a GL code: every transaction carrying the code goes to its
 * 會計科目. A 規則 that adds another condition maps only some of them, so it is an ordinary 規則, and the 對照 table
 * shows the code as 不對照.
 */
export const isGlMapping = (r: RuleConditions) => onlyCondition(r) === "gl_code";
/** The 待確認 page's 「這個對象以後都這樣分」: 對象 equals the payee, and nothing else. */
const isPayeeRule = (r: RuleConditions) => onlyCondition(r) === "payee" && r.payee_type === "equals";

/** A 規則's fields besides its conditions (RULE_CONDITIONS), by name. */
export const RULE_FIELDS = {
  priority: numberField("優先順序", { min: 1, max: 999, empty: 100 }),
  category_code: pickField("分類"),
};

/** A 規則 from the form. Throws LedgerError on the values it cannot take. */
export function ruleFromForm(b: Form): RuleInput {
  const [fields, conditions] = readParts(() => readForm(b, RULE_FIELDS), () => conditionsFromForm(b));
  return { ...fields, ...conditions, auto_confirm: b.auto_confirm ? 1 : 0 };
}

/** The page's form showing 規則 r: what ruleFromForm reads back to the same 規則. */
export const ruleForm = (r: RuleInput): Record<string, string> => ({
  ...conditionsForm(r), priority: String(r.priority), category_code: r.category_code, auto_confirm: r.auto_confirm ? "1" : "",
});

/**
 * Why a 規則 cannot use 會計科目 `code`, or null: it must exist and be active. `keep` is the one the 規則 has now, which
 * it may keep even once inactive. Never 待分類: a 規則 is what files a 交易, and one that files nothing would still take
 * the 交易 it matches out of the AI's queue.
 */
async function categoryProblem(db: D1Database, code: string, keep?: string): Promise<LedgerError | null> {
  if (code === UNCATEGORIZED) return new LedgerError("規則要選一個分類，不能是待分類");
  const ok = await db.prepare("SELECT 1 FROM categories WHERE code = ? AND (active = 1 OR code = ?)").bind(code, keep ?? "").first();
  return ok ? null : new LedgerError("分類不存在或已停用");
}

/**
 * Why 規則 `r`, which is off, cannot be turned on now, or null: its 會計科目 is one it cannot use (turned off since, or
 * 待分類). setRuleActive refuses with it, and the AI 指令's 啟用 提案 shows it.
 */
export const switchOnProblem = async (db: D1Database, r: Rule): Promise<LedgerError | null> => (r.active ? null : categoryProblem(db, r.category_code));

async function requireCategory(db: D1Database, code: string) {
  const problem = await categoryProblem(db, code);
  if (problem) throw problem;
}

/**
 * Why `r` cannot be saved now, or null: the checks saveRule runs (its conditions, an active 會計科目; `keep` as in
 * categoryProblem). The AI 指令's 規則 提案 card shows the same, so the two cannot disagree.
 */
export const ruleProblem = async (db: D1Database, r: RuleInput, keep?: string): Promise<LedgerError | null> =>
  allOf([conditionsProblem(r), await categoryProblem(db, r.category_code, keep)]);

/** The fields saving `after` over 規則 `before` would change, as saved; empty when it would change nothing. */
export function ruleChanges(before: RuleInput, after: RuleInput): Partial<RuleInput> {
  const [b, a] = [pick(before), pick(after)];
  return Object.fromEntries(COLS.filter((k) => b[k] !== a[k]).map((k) => [k, a[k]]));
}

export const getRule = (db: D1Database, id: string) => db.prepare("SELECT * FROM rules WHERE id = ?").bind(id).first<Rule>();
async function mustGet(db: D1Database, id: string) {
  const r = await getRule(db, id);
  if (!r) throw new LedgerError("找不到這條規則", 404);
  return r;
}

/** The 規則, active or not, other than `except`, whose conditions are r's: they pick out the same 交易. */
export const sameRules = async (db: D1Database, r: RuleConditions, except?: string): Promise<Rule[]> =>
  (await listRules(db)).filter((x) => x.id !== except && sameConditions(x, r));

const insertStmt = (db: D1Database, id: string, r: RuleInput) =>
  db.prepare(`INSERT INTO rules (id, ${COLS.join(", ")}, created_at) VALUES (?, ${COLS.map(() => "?").join(", ")}, ?)`).bind(id, ...COLS.map((k) => r[k]), nowIso());
/** What a change to a 規則 holds as read: its settings and whether it is active. */
const HOLDS = [...COLS, "active"] as const satisfies (keyof Rule)[];

/**
 * A change to 規則 `old` as it was read, committed with the caller's own statements (`commitChange`): refused (409)
 * with nothing written when the 規則 changed since it was read or since the owner saw it (`decidedOn`), and, with
 * statements of the caller's, when nothing changes. Returns whether it changed the 規則.
 */
async function changeRule(db: D1Database, old: Rule, next: Partial<Rule>, audit: { action: "update" | "activate" | "deactivate"; from?: Label }, opts: CommitWith): Promise<boolean> {
  const g = asReadChange(db, { entity: "rule", id: old.id, read: old, holds: HOLDS, next, audit: { actor: "user", action: audit.action, ...(audit.from ? { after: { from: audit.from } } : {}) } });
  return (await commitChange(db, g, { ...opts, refuseMeanwhile: true })) === "changed";
}

/**
 * Creates a 規則 (no `id`; `opts.newId` names it, for a caller that needs its id before the write) or edits one, then
 * applies the 規則 again to the 交易 still awaiting confirmation. Returns the 規則's id. An edit is written as
 * `changeRule` does: one that changes nothing writes nothing.
 */
export async function saveRule(db: D1Database, input: RuleInput, id?: string, opts: { newId?: string } & CommitWith = {}): Promise<string> {
  const r = pick(input);
  const old = id ? await mustGet(db, id) : null;
  const problem = await ruleProblem(db, r, old?.category_code);
  if (problem) throw problem;
  const saved = old?.id ?? opts.newId ?? ulid();
  if (old) await changeRule(db, old, r, { action: "update" }, opts);
  else await commitChange(db, newRows("rule", [insertStmt(db, saved, r), auditEntry(db, { actor: "user", action: "create", entity: "rule", id: saved, after: r })]), opts);
  await reapplyRules(db);
  return saved;
}

/** Deletes a 規則, held as `changeRule` holds it. The 交易 it already filed stay as they are. */
export async function removeRule(db: D1Database, id: string, opts: CommitWith = {}): Promise<void> {
  const old = await mustGet(db, id);
  const g = guardedChange(db, {
    entity: "rule",
    id,
    guard: HOLDS.map((k) => `${k} IS ?`).join(" AND "),
    binds: HOLDS.map((k) => old[k]),
    set: null,
    audit: { actor: "user", action: "delete", before: pick(old) },
  });
  await commitChange(db, { ...g, now: { ...old } }, { ...opts, refuseMeanwhile: true });
}

/**
 * Turns a 規則 on or off; false when it is so already, and nothing is written. Turning it on applies it again to the
 * 交易 awaiting confirmation, and is refused while its 會計科目 is one it cannot use (turned off since, or 待分類); turning
 * it off leaves the 交易 it filed as they are. Held as `changeRule` holds it.
 */
export async function setRuleActive(db: D1Database, id: string, active: boolean, from?: Label, opts: CommitWith = {}): Promise<boolean> {
  const old = await mustGet(db, id);
  const problem = active ? await switchOnProblem(db, old) : null;
  if (problem) throw problem;
  if (!(await changeRule(db, old, { active: active ? 1 : 0 }, { action: active ? "activate" : "deactivate", from }, opts))) return false;
  if (active) await reapplyRules(db);
  return true;
}

/**
 * The active 規則, in the order they are matched: by priority, then the oldest first. Not one whose 會計科目 is off: that
 * is refused on both sides (setRuleActive, categoryEditProblem), but both can be asked for at the same moment.
 */
const loadActive = async (db: D1Database) =>
  (await db.prepare("SELECT r.* FROM rules r JOIN categories c ON c.code = r.category_code AND c.active = 1 WHERE r.active = 1 ORDER BY r.priority, r.created_at").all<Rule>()).results;

/** The first of rules, in matching order, of a kind (a GL code 對照, a 待確認 page 規則) for a value, by the case rule. */
const firstOfKind = (rules: Rule[], is: (r: Rule) => boolean, column: "gl_code" | "payee_value", value: string) =>
  rules.find((r) => is(r) && sameValue(r[column], value));

/** The active 規則, loaded once (for a sync run, a re-apply or a page), and what they answer. */
export interface ActiveRules {
  /**
   * The 規則 that applies to this transaction: the first, in matching order, whose conditions all hold; null if none,
   * and null for a Stripe payment whose products lead to different 會計科目 (productsDisagree): it waits for the owner.
   */
  ruleFor(txn: Matchable): Rule | null;
  /** The GL code 對照 of a GL code, by the case rule (the first in matching order, if there are several). */
  glMapping(gl: string): Rule | undefined;
}

/**
 * A Stripe payment of more than one product, whose products lead to different 會計科目 by 規則: for each product, the
 * first 「Stripe 商品」 規則 that would file a payment of that product alone (its other conditions held against this
 * payment). No 規則 files such a payment, not even one on other conditions further down: the owner picks (ADR 0011 §8).
 */
function productsDisagree(rules: Rule[], txn: Matchable, facts: RuleFacts): boolean {
  const products = [...new Set(facts.stripeProducts)];
  if (products.length < 2) return false;
  const codes = new Set<string>();
  for (const p of products) {
    const one = { ...facts, stripeProducts: [p] };
    const r = rules.find((x) => x.stripe_product_id && conditionsMatch(x, txn, one));
    if (r) codes.add(r.category_code);
  }
  return codes.size > 1;
}

export async function activeRules(db: D1Database): Promise<ActiveRules> {
  const rules = await loadActive(db);
  return {
    ruleFor(txn) {
      const facts = ruleFacts(txn);
      if (productsDisagree(rules, txn, facts)) return null;
      return rules.find((r) => conditionsMatch(r, txn, facts)) ?? null;
    },
    glMapping: (gl) => firstOfKind(rules, isGlMapping, "gl_code", gl),
  };
}

/** Counts a hit for the 規則 that filed a transaction (the 規則 page shows the count). */
export async function recordHit(db: D1Database, rule: Pick<Rule, "id">): Promise<void> {
  await db.prepare("UPDATE rules SET hit_count = hit_count + 1 WHERE id = ?").bind(rule.id).run();
}

/** The active 規則 of a kind for a value, by the case rule: the one that would apply. */
async function findSingle(db: D1Database, is: (r: Rule) => boolean, column: "gl_code" | "payee_value", value: string) {
  return firstOfKind(await loadActive(db), is, column, value) ?? null;
}

/**
 * Points the 規則 findSingle found at draft's 會計科目, or creates draft when there is none; false when it points there
 * already. The 規則 found is changed only if it is still as it was read: refused (409) with nothing written otherwise.
 */
async function upsertSingle(db: D1Database, existing: Rule | null, draft: RuleInput, from: Label, opts: CommitWith = {}): Promise<boolean> {
  if (existing) {
    if (existing.category_code === draft.category_code) return false;
    await changeRule(db, existing, { category_code: draft.category_code }, { action: "update", from }, opts);
  } else {
    const id = ulid();
    const insert = [insertStmt(db, id, draft), auditEntry(db, { actor: "user", action: "create", entity: "rule", id, after: { ...draft, from } })];
    await commitChange(db, newRows("rule", insert, { category_code: null }), opts);
  }
  await reapplyRules(db);
  return true;
}

/** The GL code 對照 that applies to GL code `gl` now (by the case rule); null when it is 不對照. */
export const glMappingOf = (db: D1Database, gl: string) => findSingle(db, isGlMapping, "gl_code", gl.trim());

/** Why GL code `gl` cannot be mapped to `code` (null: 不對照) now, or null: the checks mapGlCode runs. */
export async function glMappingProblem(db: D1Database, gl: string, code: string | null): Promise<LedgerError | null> {
  gl = gl.trim();
  if (!gl || gl.length > 200) return new LedgerError("GL code 不對");
  return code ? categoryProblem(db, code) : null;
}

/**
 * GL code 對照: the transactions carrying gl go to code; a null code deactivates the 對照. A hit is marked 自動, not
 * confirmed: Mercury's GL code may be its own model's guess. False when the 對照 is so already, and nothing is written.
 */
export async function mapGlCode(db: D1Database, gl: string, code: string | null, opts: CommitWith = {}): Promise<boolean> {
  const problem = await glMappingProblem(db, gl, code);
  if (problem) throw problem;
  gl = gl.trim();
  const cur = await findSingle(db, isGlMapping, "gl_code", gl);
  if (!code) return cur ? setRuleActive(db, cur.id, false, "GL code 對照", opts) : false;
  return upsertSingle(db, cur, { ...NO_CONDITIONS, gl_code: gl, priority: GL_RULE_PRIORITY, category_code: code, auto_confirm: 0 }, "GL code 對照", opts);
}

/** The 待確認 page's 「這個對象以後都這樣分」: a 規則 whose 對象 equals the payee; a hit is confirmed. */
export async function upsertPayeeRule(db: D1Database, payeeNorm: string | null, code: string): Promise<void> {
  if (!payeeNorm) return;
  await requireCategory(db, code);
  const cur = await findSingle(db, isPayeeRule, "payee_value", payeeNorm);
  await upsertSingle(db, cur, { ...NO_CONDITIONS, payee_type: "equals", payee_value: payeeNorm, priority: 100, category_code: code, auto_confirm: 1 }, "待確認頁");
}

/** The active 規則 that file under this 會計科目 (checked before it is turned off). */
export const activeRulesUsing = async (db: D1Database, code: string) =>
  (await db.prepare("SELECT * FROM rules WHERE category_code = ? AND active = 1").bind(code).all<Rule>()).results;

/** Every 規則, the active ones first, each part in matching order (the 規則 page, the AI 指令). */
export const listRules = async (db: D1Database) =>
  (await db.prepare("SELECT * FROM rules ORDER BY active DESC, priority, created_at").all<Rule>()).results;
