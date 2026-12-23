// The conditions a 規則 can have, each described once: the columns it is stored in, how it is read from the form,
// how it matches a transaction, how it reads in Chinese and, for a value picked from a list, where the list comes
// from. Storage (src/rules.ts), the form and the list on the 規則 page, the AI command's list_rules, the 紀錄
// labels and the "at least one condition" message all derive from RULE_CONDITIONS: a new condition is one entry
// here, one column in a migration, and a row in test/rule-conditions.test.ts.
import type { Txn } from "./ledger/write";
import { LedgerError } from "./lib/errors";
import { str, type Form } from "./lib/form";
import { fmtDollars, fmtMoney, parseDollars } from "./lib/util";
import { mercuryFacts, mercurySql, type MercuryFacts } from "./sync/mercury-facts";
import { stripeFacts } from "./sync/stripe-facts";

type MatchType = "equals" | "contains";

/** The columns of `rules` that hold its conditions. Null means the condition is not set. */
export type RuleConditions = {
  payee_type: MatchType | null;
  payee_value: string | null;
  desc_type: MatchType | null;
  desc_value: string | null;
  gl_code: string | null;
  txn_kind: string | null;
  counterparty_id: string | null;
  card_id: string | null;
  stripe_product_id: string | null;
  direction: "in" | "out" | null;
  amount_min_cents: number | null;
  amount_max_cents: number | null;
};
type Column = keyof RuleConditions;
type TextColumn = { [K in Column]: RuleConditions[K] extends string | null ? K : never }[Column];

export const NO_CONDITIONS: RuleConditions = {
  payee_type: null, payee_value: null, desc_type: null, desc_value: null, gl_code: null, txn_kind: null, counterparty_id: null,
  card_id: null, stripe_product_id: null, direction: null, amount_min_cents: null, amount_max_cents: null,
};

/** What the conditions read from a transaction; facts are its Mercury or Stripe data, parsed once per transaction. */
export type Matchable = Pick<Txn, "payee_norm" | "description" | "amount_cents"> & { source?: string; raw_json?: string | null };
export type RuleFacts = Pick<MercuryFacts, "counterpartyId" | "kind" | "cardId" | "glCodes"> & {
  /** The product IDs of a Stripe payment (its gross 交易), a product sold twice listed twice; empty for anything else */
  stripeProducts: string[];
};

/** The facts of a transaction the conditions read: a Stripe 交易 has no Mercury data, a Mercury one no products. */
export function ruleFacts(txn: Matchable): RuleFacts {
  if (txn.source !== "stripe") return { ...mercuryFacts(txn.raw_json ?? null), stripeProducts: [] };
  const f = stripeFacts(txn.raw_json ?? null);
  return { counterpartyId: null, kind: null, cardId: null, glCodes: [], stripeProducts: f.part === "gross" ? f.products.map((p) => p.id) : [] };
}

/** A value offered in the form's list: what is stored, what the owner reads, and on how many transactions it is. */
export interface Choice {
  value: string;
  name: string;
  n?: number;
}

/**
 * The case rule, the one used for matching a transaction, finding a 規則 by its value and grouping the form's
 * choices: text is compared trimmed and upper-cased.
 */
const caseKey = (s: string) => s.trim().toUpperCase();
export const sameValue = (a: string | null | undefined, b: string | null | undefined) => a != null && b != null && caseKey(a) === caseKey(b);

/** How the form shows a condition. */
export type ConditionInput =
  /** A text box with 包含／等於 in front. */
  | { kind: "text"; type: "payee_type" | "desc_type"; value: "payee_value" | "desc_value"; max: number; placeholder?: string }
  /** A list of choices after 不限; hint follows the label. */
  | { kind: "pick"; name: TextColumn; hint?: string }
  /** Two amounts in dollars. */
  | { kind: "range"; bounds: { name: string; label: string; column: "amount_min_cents" | "amount_max_cents" }[] };

export interface Condition {
  /** What the owner reads: the form's label and the start of the condition's sentence. */
  label: string;
  /** The columns it is stored in, each with the label 紀錄 shows a change of it under. */
  columns: Partial<Record<Column, string>>;
  /** 方向 and 金額範圍 only narrow what another condition picks: a 規則 needs one condition that does not. */
  narrowsOnly?: true;
  input: ConditionInput;
  /** Its columns from the form, null when left empty. Throws LedgerError on a value it cannot take. */
  parse(form: Form): Partial<RuleConditions>;
  /** A check across its columns when a 規則 is saved. */
  check?(r: RuleConditions): void;
  isSet(r: RuleConditions): boolean;
  /** Asked only when set. */
  matches(r: RuleConditions, txn: Matchable, facts: RuleFacts): boolean;
  /** Its sentence, e.g. 對象等於「GITHUB」; asked only when set. choices are this condition's, to show a name for an ID. */
  describe(r: RuleConditions, choices: readonly Choice[]): string;
  /** Where the form's list comes from. */
  choices?(db: D1Database): Promise<Choice[]>;
}

const textField = (form: Form, name: string, max: number, label: string) => {
  const v = str(form[name]);
  if (v.length > max) throw new LedgerError(`${label}最多 ${max} 字`);
  return v || null;
};

/** Free text compared with the transaction's payee or description; stored upper-case. */
function text(label: string, type: "payee_type" | "desc_type", value: "payee_value" | "desc_value", field: (t: Matchable) => string | null, placeholder?: string): Condition {
  const max = 200;
  return {
    label,
    columns: { [type]: `${label}比對方式`, [value]: label },
    input: { kind: "text", type, value, max, placeholder },
    parse: (form) => {
      const v = textField(form, value, max, label)?.toUpperCase() ?? null;
      const t = str(form[type]) || "contains";
      if (v && t !== "equals" && t !== "contains") throw new LedgerError("比對方式只能是包含或等於");
      const match: MatchType | null = v ? (t as MatchType) : null;
      return { [type]: match, [value]: v };
    },
    isSet: (r) => !!r[value],
    matches: (r, txn) => {
      const f = caseKey(field(txn) ?? "");
      const v = caseKey(r[value]!);
      return r[type] === "equals" ? f === v : f.includes(v);
    },
    describe: (r) => `${label}${r[type] === "equals" ? "等於" : "包含"}「${r[value]}」`,
  };
}

/** Joins a label and a word, with a space after Latin text: GL code 是, Mercury 對象是. */
const spaced = (label: string, word: string) => `${label}${/[A-Za-z0-9]$/.test(label) ? " " : ""}${word}`;

/**
 * A value of the transaction's Mercury or Stripe data, picked from those seen on the ledger. named: the list's name is
 * shown instead of the stored ID (fallback when the ID is no longer on the ledger). every: the condition holds when the
 * transaction has at least one value and every one is the picked value; otherwise when any one is.
 */
function pick(o: {
  label: string;
  column: "gl_code" | "txn_kind" | "counterparty_id" | "card_id" | "stripe_product_id";
  max: number;
  hint?: string;
  values: (f: RuleFacts) => (string | null)[];
  every?: true;
  choices: (db: D1Database) => Promise<Choice[]>;
  named?: (id: string) => string;
}): Condition {
  return {
    label: o.label,
    columns: { [o.column]: o.label },
    input: { kind: "pick", name: o.column, hint: o.hint },
    parse: (form) => ({ [o.column]: textField(form, o.column, o.max, o.label) }),
    isSet: (r) => !!r[o.column],
    matches: (r, _txn, facts) => {
      const vs = o.values(facts);
      const is = (v: string | null) => sameValue(v, r[o.column]);
      return o.every ? vs.length > 0 && vs.every(is) : vs.some(is);
    },
    describe: (r, choices) => {
      const v = r[o.column]!;
      return `${spaced(o.label, "是")}「${o.named ? (choices.find((c) => sameValue(c.value, v))?.name ?? o.named(v)) : v}」`;
    },
    choices: o.choices,
  };
}

const LIVE = "t.source = 'mercury' AND t.status != 'void'";
const RAW = mercurySql.safe("t.raw_json");

/** Values (one row each) that differ only in case are one choice (the case rule), shown in their most common spelling. */
function byCase(rows: Required<Choice>[], limit: number): Choice[] {
  const groups = new Map<string, Required<Choice>[]>();
  for (const r of rows) groups.set(caseKey(r.value), [...(groups.get(caseKey(r.value)) ?? []), r]);
  return [...groups.values()]
    .map((g) => {
      const top = g.reduce((a, b) => (b.n > a.n || (b.n === a.n && b.value < a.value) ? b : a));
      return { ...top, n: g.reduce((s, r) => s + r.n, 0) };
    })
    .sort((a, b) => b.n - a.n || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, limit);
}

async function glCodeChoices(db: D1Database): Promise<Choice[]> {
  // One row per transaction and spelling: a transaction carrying a code in two spellings still counts once.
  const { results } = await db
    .prepare(`SELECT DISTINCT txn_id, trim(gl) AS code FROM (${mercurySql.glCodeRows("t", LIVE)}) WHERE gl IS NOT NULL AND trim(gl) != ''`)
    .all<{ txn_id: string; code: string }>();
  const once = new Map(results.map((r) => [`${r.txn_id}\n${caseKey(r.code)}`, r.code]));
  const n = new Map<string, number>();
  for (const code of once.values()) n.set(code, (n.get(code) ?? 0) + 1);
  return byCase([...n].map(([code, k]) => ({ value: code, name: code, n: k })), 300);
}

/**
 * The products of the Stripe payments on the ledger, by ID, each with the name of its latest payment (a product renamed
 * in Stripe shows its new name) and how many payments it is on.
 */
async function stripeProductChoices(db: D1Database): Promise<Choice[]> {
  const { results } = await db
    .prepare(
      `SELECT json_extract(p.value, '$.id') AS product_id, json_extract(p.value, '$.name') AS name, t.id AS txn_id, t.txn_date, t.created_at
       FROM transactions t, json_each(CASE WHEN json_valid(t.raw_json) THEN t.raw_json ELSE '{}' END, '$.products') p
       WHERE t.source = 'stripe' AND t.status != 'void' AND CASE WHEN json_valid(t.raw_json) THEN json_extract(t.raw_json, '$.part') = 'gross' ELSE 0 END AND product_id IS NOT NULL
       ORDER BY t.txn_date DESC, t.created_at DESC`,
    )
    .all<{ product_id: string; name: string | null; txn_id: string }>();
  const byId = new Map<string, { name: string; txns: Set<string> }>();
  for (const r of results) {
    const p = byId.get(r.product_id) ?? { name: r.name || r.product_id, txns: new Set<string>() };
    p.txns.add(r.txn_id);
    byId.set(r.product_id, p);
  }
  return [...byId]
    .map(([value, p]) => ({ value, name: p.name, n: p.txns.size }))
    .sort((a, b) => b.n - a.n || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, 300);
}

const cardShort = (id: string) => `卡片 …${id.replace(/-/g, "").slice(-4)}`;

const DIRECTIONS: Choice[] = [
  { value: "out", name: "流出" },
  { value: "in", name: "流入" },
];

function money(v: unknown) {
  if (!str(v)) return null;
  const n = parseDollars(str(v));
  if (n == null || n < 0) throw new LedgerError("金額範圍格式不對");
  return n;
}

/** In the order the form shows them and a 規則 reads. */
export const RULE_CONDITIONS = {
  payee: text("對象", "payee_type", "payee_value", (t) => t.payee_norm, "例如：GITHUB"),
  desc: text("描述", "desc_type", "desc_value", (t) => t.description),
  gl_code: pick({ label: "GL code", column: "gl_code", max: 200, values: (f) => f.glCodes, choices: glCodeChoices }),
  txn_kind: pick({
    label: "交易類型", column: "txn_kind", max: 100, values: (f) => [f.kind],
    choices: async (db) => {
      const { results } = await db
        .prepare(`SELECT ${mercurySql.kind(RAW)} AS txn_kind, COUNT(*) AS n FROM transactions t WHERE ${LIVE} AND txn_kind IS NOT NULL GROUP BY txn_kind ORDER BY n DESC LIMIT 100`)
        .all<{ txn_kind: string; n: number }>();
      return byCase(results.map((r) => ({ value: r.txn_kind, name: r.txn_kind, n: r.n })), 100);
    },
  }),
  counterparty: pick({
    label: "Mercury 對象", hint: "對方改名也認得", column: "counterparty_id", max: 200, values: (f) => [f.counterpartyId], named: (id) => id,
    choices: async (db) => {
      const { results } = await db
        .prepare(`SELECT ${mercurySql.counterpartyId(RAW)} AS cp_id, MAX(${mercurySql.counterpartyName(RAW)}) AS cp_name, COUNT(*) AS n FROM transactions t WHERE ${LIVE} AND cp_id IS NOT NULL GROUP BY cp_id ORDER BY n DESC, cp_name LIMIT 300`)
        .all<{ cp_id: string; cp_name: string | null; n: number }>();
      return byCase(results.map((r) => ({ value: r.cp_id, name: r.cp_name ?? r.cp_id, n: r.n })), 300);
    },
  }),
  card: pick({
    label: "卡片", column: "card_id", max: 200, values: (f) => [f.cardId], named: cardShort,
    choices: async (db) => {
      const { results } = await db
        .prepare(`SELECT ${mercurySql.cardId(RAW)} AS card, MAX(a.name) AS account, COUNT(*) AS n FROM transactions t JOIN money_accounts a ON a.id = t.account_id WHERE ${LIVE} AND card IS NOT NULL GROUP BY card ORDER BY n DESC LIMIT 100`)
        .all<{ card: string; account: string; n: number }>();
      return byCase(results.map((r) => ({ value: r.card, name: `${r.account}・${cardShort(r.card)}`, n: r.n })), 100);
    },
  }),
  // By product ID, so a product renamed in Stripe keeps its 規則 (ADR 0011 §8)
  stripe_product: pick({
    label: "Stripe 商品", hint: "商品改名也認得", column: "stripe_product_id", max: 200, values: (f) => f.stripeProducts, every: true, named: (id) => id,
    choices: stripeProductChoices,
  }),
  direction: {
    label: "方向",
    columns: { direction: "方向" },
    narrowsOnly: true,
    input: { kind: "pick", name: "direction" },
    parse: (form) => {
      const d = str(form.direction) || null;
      if (d && !DIRECTIONS.some((c) => c.value === d)) throw new LedgerError("方向只能是流出或流入");
      return { direction: d as RuleConditions["direction"] };
    },
    isSet: (r) => r.direction != null,
    matches: (r, txn) => (r.direction === "in" ? txn.amount_cents > 0 : txn.amount_cents < 0),
    describe: (r) => `方向是${DIRECTIONS.find((c) => c.value === r.direction)!.name}`,
    choices: async () => DIRECTIONS,
  },
  amount: {
    label: "金額範圍",
    columns: { amount_min_cents: "金額下限", amount_max_cents: "金額上限" },
    narrowsOnly: true,
    input: {
      kind: "range",
      bounds: [
        { name: "amount_min", label: "金額下限（美元，選填）", column: "amount_min_cents" },
        { name: "amount_max", label: "金額上限（美元，選填）", column: "amount_max_cents" },
      ],
    },
    parse: (form) => ({ amount_min_cents: money(form.amount_min), amount_max_cents: money(form.amount_max) }),
    check: (r) => {
      if (r.amount_min_cents != null && r.amount_max_cents != null && r.amount_min_cents > r.amount_max_cents) throw new LedgerError("金額下限不能大於上限");
    },
    isSet: (r) => r.amount_min_cents != null || r.amount_max_cents != null,
    // Either direction: the bounds are on the amount without its sign.
    matches: (r, txn) => {
      const abs = Math.abs(txn.amount_cents);
      return (r.amount_min_cents == null || abs >= r.amount_min_cents) && (r.amount_max_cents == null || abs <= r.amount_max_cents);
    },
    describe: ({ amount_min_cents: min, amount_max_cents: max }) =>
      min != null && max != null ? `金額在 ${fmtMoney(min)} 到 ${fmtMoney(max)} 之間` : min != null ? `金額至少 ${fmtMoney(min)}` : `金額不超過 ${fmtMoney(max!)}`,
  },
} satisfies Record<string, Condition>;

export type ConditionKey = keyof typeof RULE_CONDITIONS;
const ENTRIES = Object.entries(RULE_CONDITIONS) as [ConditionKey, Condition][];

const orList = (xs: string[], last: string) => (xs.length > 1 ? `${xs.slice(0, -1).join("、")}${last}${xs.at(-1)}` : xs.join(""));
const selecting = ENTRIES.filter(([, c]) => !c.narrowsOnly).map(([, c]) => c.label);
const narrowing = ENTRIES.filter(([, c]) => c.narrowsOnly).map(([, c]) => c.label);

/** The conditions, for text that lists them: 對象、描述、…、卡片，加上方向和金額範圍. */
export const CONDITION_LIST = `${selecting.join("、")}，加上${orList(narrowing, "和")}`;

/** A 規則's conditions from the form. Throws LedgerError on a value a condition cannot take. */
export const conditionsFromForm = (form: Form): RuleConditions => Object.assign({ ...NO_CONDITIONS }, ...ENTRIES.map(([, c]) => c.parse(form)));

/** The form's fields for one condition's input, as they show r's values. */
function inputValues(input: ConditionInput, r: RuleConditions): Record<string, string> {
  switch (input.kind) {
    case "text":
      return { [input.type]: r[input.type] ?? "contains", [input.value]: r[input.value] ?? "" };
    case "pick":
      return { [input.name]: r[input.name] ?? "" };
    case "range":
      return Object.fromEntries(input.bounds.map((b) => [b.name, r[b.column] == null ? "" : fmtDollars(r[b.column]!)]));
  }
}

/** The form's fields showing a 規則's conditions: what conditionsFromForm reads back to the same conditions. */
export const conditionsForm = (r: RuleConditions): Record<string, string> => Object.assign({}, ...ENTRIES.map(([, c]) => inputValues(c.input, r)));

/** Two 規則 set the same conditions to the same values, text by the case rule: they pick out the same 交易. */
export const sameConditions = (a: RuleConditions, b: RuleConditions): boolean =>
  (Object.keys(NO_CONDITIONS) as Column[]).every((k) => {
    const [x, y] = [a[k], b[k]];
    return typeof x === "string" && typeof y === "string" ? sameValue(x, y) : x === y;
  });

const picksOut = (r: RuleConditions) => ENTRIES.some(([, c]) => !c.narrowsOnly && c.isSet(r));

/** What every saved 規則 must satisfy: one condition that picks transactions out, and each condition's own check. */
export function checkConditions(r: RuleConditions): void {
  if (!picksOut(r)) throw new LedgerError(`至少要設一個條件：${orList(selecting, "或")}`);
  for (const [, c] of ENTRIES) c.check?.(r);
}

/** All the conditions a 規則 sets hold for the transaction. A 規則 with nothing that picks transactions out matches none. */
export const conditionsMatch = (r: RuleConditions, txn: Matchable, facts: RuleFacts): boolean =>
  picksOut(r) && ENTRIES.every(([, c]) => !c.isSet(r) || c.matches(r, txn, facts));

/** The condition a 規則 sets, when it sets exactly one (a GL code 對照, a 規則 made from the 待確認 page). */
export function onlyCondition(r: RuleConditions): ConditionKey | null {
  const set = ENTRIES.filter(([, c]) => c.isSet(r));
  return set.length === 1 ? set[0][0] : null;
}

/** The form's lists, by condition (empty for one typed in). */
export type RuleChoices = Record<ConditionKey, Choice[]>;

export async function ruleChoices(db: D1Database): Promise<RuleChoices> {
  const lists = await Promise.all(ENTRIES.map(([, c]) => c.choices?.(db) ?? Promise.resolve([])));
  return Object.fromEntries(ENTRIES.map(([k], i) => [k, lists[i]])) as RuleChoices;
}

/** One sentence per condition the 規則 sets. choices turn IDs into the names the form shows. */
export const describeConditions = (r: RuleConditions, choices?: RuleChoices): string[] =>
  ENTRIES.filter(([, c]) => c.isSet(r)).map(([k, c]) => c.describe(r, choices?.[k] ?? []));

/** The whole 規則 in one line: 對象等於「GITHUB」，且 方向是流出，且 金額不超過 $50.00. */
export const describeRule = (r: RuleConditions, choices?: RuleChoices) => describeConditions(r, choices).join("，且 ");

/**
 * The label 紀錄 shows a change of each condition column under, in the order the conditions read. The 規則
 * vocabulary of the audit module (src/lib/audit.ts) is built on it. That every column has one is checked in
 * test/rule-conditions.test.ts: the compiler cannot see through the merge.
 */
export const CONDITION_COLUMN_LABEL = Object.assign({}, ...ENTRIES.map(([, c]) => c.columns)) as Record<Column, string>;
