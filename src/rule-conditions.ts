// The conditions a 規則 can have, each described once: the columns it is stored in, how it is read from the form,
// how it matches a transaction, how it reads, for a value picked from a list, where the list comes from,
// and how the AI 指令 gives it (`ai`). Storage (src/rules.ts), the form and the list on the 規則 page, the AI 指令's
// 規則 tools (src/command/) and what they show the AI (src/ai-view.ts), the 紀錄 labels and the "at least one
// condition" message all derive from RULE_CONDITIONS: a new condition is one entry here, one column in a migration,
// and a row in test/rule-conditions.test.ts.
import { z } from "zod";
import { capital, dots, inLang, labels, listOf, msg, said, say, toSay, type Label, type Message } from "./i18n";
import type { Txn } from "./ledger/write";
import { LedgerError, allOf } from "./lib/errors";
import { readParts, str, textField, type Form } from "./lib/form";
import { fmtDollars, fmtMoney, parseDollars } from "./lib/util";
import { mercuryFacts, mercurySql, type MercuryFacts } from "./sync/mercury-facts";
import { stripeFacts } from "./sync/stripe-facts";

const MATCH = z.enum(["equals", "contains"]);
type MatchType = z.infer<typeof MATCH>;
export const MATCH_LABEL = labels<MatchType>({ contains: "包含", equals: "等於" });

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

/** A value offered in the form's list: what is stored, what the owner reads (in the language of now), and on how many transactions it is. */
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
  | { kind: "text"; type: "payee_type" | "desc_type"; value: "payee_value" | "desc_value"; max: number; placeholder?: Message }
  /** A list of choices after 不限; hint follows the label. */
  | { kind: "pick"; name: TextColumn; hint?: Message }
  /** Two amounts in dollars. */
  | { kind: "range"; bounds: { name: string; label: Message; column: "amount_min_cents" | "amount_max_cents" }[] };

/** How the AI 指令 gives a condition, and what its tools say of it (`AI_CONDITIONS`). */
export interface AiPart {
  /** Its fields in propose_rule and propose_rule_edit, all optional: its columns, as they are stored, unless `columns` reads them. */
  fields: z.ZodRawShape;
  /** Its columns from the fields given; choices are this condition's. Throws LedgerError on a value it cannot take. */
  columns?(given: Record<string, unknown>, choices: readonly Choice[]): Partial<RuleConditions>;
  /** How it is given: in brackets after its label in propose_rule's description. */
  how?: string;
  /** What propose_rule_edit is given to take it off, when that is not an empty text. */
  off?: string;
  /** Its values on the ledger, as list_rules gives them: the list's name, the key each value's name is under, and what the list is. */
  list?: { name: string; item: string; about: string };
}

export interface Condition {
  /** What the owner reads: the form's label and the start of the condition's sentence. */
  label: Message;
  /** The columns it is stored in, each with the label 紀錄 shows a change of it under. */
  columns: Partial<Record<Column, Message>>;
  /** 方向 and 金額範圍 only narrow what another condition picks: a 規則 needs one condition that does not. */
  narrowsOnly?: true;
  input: ConditionInput;
  /** Its columns from the form, null when left empty. Throws LedgerError on a value it cannot take. */
  parse(form: Form): Partial<RuleConditions>;
  /** Why its columns together cannot be saved, or null. */
  problem?(r: RuleConditions): LedgerError | null;
  isSet(r: RuleConditions): boolean;
  /** Asked only when set. */
  matches(r: RuleConditions, txn: Matchable, facts: RuleFacts): boolean;
  /** Its sentence, e.g. 對象等於「GITHUB」; asked only when set. choices are this condition's, to show a name for an ID. */
  describe(r: RuleConditions, choices: readonly Choice[]): string;
  /** Where the form's list comes from. */
  choices?(db: D1Database): Promise<Choice[]>;
  /** Its AI side. Without one the AI cannot set it: no tool takes it, and propose_rule says the owner can pick it on the card. */
  ai?: AiPart;
}

/** A condition's text from the form; null when it is left empty. */
const textOf = (form: Form, name: string, max: number, label: Label) => textField(label, max).read(form[name]) || null;

/** Free text compared with the transaction's payee or description; stored upper-case. `inside`: the label within a sentence. */
function text({ label, inside, type, value, field, placeholder, ai }: {
  label: Label;
  inside: Label;
  type: "payee_type" | "desc_type";
  value: "payee_value" | "desc_value";
  field: (t: Matchable) => string | null;
  placeholder?: Label;
  ai?: AiPart;
}): Condition {
  const max = 200;
  return {
    label: toSay(label),
    columns: { [type]: msg("{field}比對方式", { field: toSay(label) }), [value]: toSay(label) },
    input: { kind: "text", type, value, max, placeholder: placeholder && toSay(placeholder) },
    parse: (form) => {
      const v = textOf(form, value, max, label)?.toUpperCase() ?? null;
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
    describe: (r) => {
      const parts = { field: toSay(inside), value: r[value]! };
      return r[type] === "equals" ? say("{field}等於「{value}」", parts) : say("{field}包含「{value}」", parts);
    },
    ai,
  };
}

/**
 * A value of the transaction's Mercury or Stripe data, picked from those seen on the ledger. named: the list's name is
 * shown instead of the stored ID (fallback when the ID is no longer on the ledger). every: the condition holds when the
 * transaction has at least one value and every one is the picked value; otherwise when any one is. inside: the label
 * within a sentence, where it is another word there.
 */
function pick(o: {
  label: Label;
  inside?: Label;
  column: "gl_code" | "txn_kind" | "counterparty_id" | "card_id" | "stripe_product_id";
  max: number;
  hint?: Label;
  values: (f: RuleFacts) => (string | null)[];
  every?: true;
  choices: (db: D1Database) => Promise<Choice[]>;
  named?: (id: string) => string;
  ai?: AiPart;
}): Condition {
  return {
    label: toSay(o.label),
    columns: { [o.column]: toSay(o.label) },
    input: { kind: "pick", name: o.column, hint: o.hint && toSay(o.hint) },
    parse: (form) => ({ [o.column]: textOf(form, o.column, o.max, o.label) }),
    isSet: (r) => !!r[o.column],
    matches: (r, _txn, facts) => {
      const vs = o.values(facts);
      const is = (v: string | null) => sameValue(v, r[o.column]);
      return o.every ? vs.length > 0 && vs.every(is) : vs.some(is);
    },
    describe: (r, choices) => {
      const v = r[o.column]!;
      const parts = { field: toSay(o.inside ?? o.label), value: o.named ? (choices.find((c) => sameValue(c.value, v))?.name ?? o.named(v)) : v };
      // Chinese has a space between a label that ends in Latin text and what follows it: GL code 是, Mercury 對象是
      return /[A-Za-z0-9]$/.test(o.label) ? say("{field} 是「{value}」", parts) : say("{field}是「{value}」", parts);
    },
    choices: o.choices,
    ai: o.ai,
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

const cardShort = (id: string) => say("卡片 …{digits}", { digits: id.replace(/-/g, "").slice(-4) });

export const DIRECTION_LABEL = labels<"out" | "in">({ out: "流出", in: "流入" });
const DIRECTION_IS = labels<"out" | "in">({ out: "方向是流出", in: "方向是流入" });

function money(v: unknown) {
  if (!str(v)) return null;
  const n = parseDollars(str(v));
  if (n == null || n < 0) throw new LedgerError("金額範圍格式不對");
  return n;
}

// The kinds of field the AI gives; `about` tells it what the field is.
const aiText = (max: number, about: string) => z.string().max(max).optional().describe(about);
const aiMatch = (about: string) => MATCH.optional().describe(about);
const CENTS = z.number().int().min(0).nullable().optional();
const aiCents = (about: string) => CENTS.describe(about);

/**
 * Reads a value the AI gives by its name on the condition's list (the case rule), since it is not sent the ID. A name
 * that no value has, or that several share, is refused: the owner can pick the value on the card of a 提案 made without it.
 */
const byName = (field: string, column: TextColumn, refuse: { unknown: (name: string) => Message; shared: (name: string, n: number) => Message }): AiPart["columns"] =>
  (given, choices) => {
    const name = str(given[field]);
    if (!name) return { [column]: null };
    const hits = choices.filter((c) => sameValue(c.name, name));
    if (hits.length !== 1) throw new LedgerError(hits.length ? refuse.shared(name, hits.length) : refuse.unknown(name));
    return { [column]: hits[0].value };
  };

/** In the order the form shows them and a 規則 reads. */
export const RULE_CONDITIONS = {
  payee: text({
    label: "對象", inside: "對象##句中", type: "payee_type", value: "payee_value", field: (t) => t.payee_norm, placeholder: "例如：GITHUB",
    ai: {
      fields: { payee_type: aiMatch("對象的比對方式：equals 等於、contains 包含"), payee_value: aiText(200, "對象（交易上的對象名稱）") },
      how: "payee_value，交易上的對象名稱，不分大小寫；payee_type equals 等於、contains 包含，預設 contains",
    },
  }),
  desc: text({
    label: "描述", inside: "描述##句中", type: "desc_type", value: "desc_value", field: (t) => t.description,
    ai: { fields: { desc_type: aiMatch("描述的比對方式"), desc_value: aiText(200, "描述") }, how: "desc_value、desc_type" },
  }),
  gl_code: pick({
    label: "GL code", column: "gl_code", max: 200, values: (f) => f.glCodes, choices: glCodeChoices,
    ai: {
      fields: { gl_code: aiText(200, "GL code（list_rules 的 gl_codes）") },
      list: { name: "gl_codes", item: "gl_code", about: "規則頁下方的 GL code 對照表：帳上交易帶的每個 GL code、幾筆交易、對照到哪個分類（null 是不對照）" },
    },
  }),
  txn_kind: pick({
    label: "交易類型", inside: "交易類型##句中", column: "txn_kind", max: 100, values: (f) => [f.kind],
    ai: { fields: { txn_kind: aiText(100, "Mercury 的交易類型，例如 outgoingPayment、debitCardTransaction") }, how: "Mercury 的 kind，例如 outgoingPayment" },
    choices: async (db) => {
      const { results } = await db
        .prepare(`SELECT ${mercurySql.kind(RAW)} AS txn_kind, COUNT(*) AS n FROM transactions t WHERE ${LIVE} AND txn_kind IS NOT NULL GROUP BY txn_kind ORDER BY n DESC LIMIT 100`)
        .all<{ txn_kind: string; n: number }>();
      return byCase(results.map((r) => ({ value: r.txn_kind, name: r.txn_kind, n: r.n })), 100);
    },
  }),
  // No `ai` here nor on 卡片: the AI is not sent their ids (docs/usage.md, What is sent to the AI), so it cannot give one
  counterparty: pick({
    label: "Mercury 對象", inside: "Mercury 對象##句中", hint: "對方改名也認得", column: "counterparty_id", max: 200, values: (f) => [f.counterpartyId], named: (id) => id,
    choices: async (db) => {
      const { results } = await db
        .prepare(`SELECT ${mercurySql.counterpartyId(RAW)} AS cp_id, MAX(${mercurySql.counterpartyName(RAW)}) AS cp_name, COUNT(*) AS n FROM transactions t WHERE ${LIVE} AND cp_id IS NOT NULL GROUP BY cp_id ORDER BY n DESC, cp_name LIMIT 300`)
        .all<{ cp_id: string; cp_name: string | null; n: number }>();
      return byCase(results.map((r) => ({ value: r.cp_id, name: r.cp_name ?? r.cp_id, n: r.n })), 300);
    },
  }),
  card: pick({
    label: "卡片##規則條件", inside: "卡片##句中", column: "card_id", max: 200, values: (f) => [f.cardId], named: cardShort,
    choices: async (db) => {
      const { results } = await db
        .prepare(`SELECT ${mercurySql.cardId(RAW)} AS card, MAX(a.name) AS account, COUNT(*) AS n FROM transactions t JOIN money_accounts a ON a.id = t.account_id WHERE ${LIVE} AND card IS NOT NULL GROUP BY card ORDER BY n DESC LIMIT 100`)
        .all<{ card: string; account: string; n: number }>();
      return byCase(results.map((r) => ({ value: r.card, name: dots(said(r.account), cardShort(r.card)), n: r.n })), 100);
    },
  }),
  // By product ID, so a product renamed in Stripe keeps its 規則 (ADR 0011 §8)
  stripe_product: pick({
    label: "Stripe 商品", inside: "Stripe 商品##句中", hint: "商品改名也認得", column: "stripe_product_id", max: 200, values: (f) => f.stripeProducts, every: true, named: (id) => id,
    choices: stripeProductChoices,
    ai: {
      fields: { stripe_product: aiText(200, "Stripe 商品的名稱（list_rules 的 stripe_products）") },
      columns: byName("stripe_product", "stripe_product_id", {
        unknown: (name) => msg("帳上沒有叫「{name}」的 Stripe 商品（list_rules 的 stripe_products）", { name }),
        shared: (name, n) => msg("有 {n} 個 Stripe 商品叫「{name}」，不提這個條件，請負責人在卡片上選", { n, name }),
      }),
      how: "stripe_product，list_rules 的 stripe_products 裡的名稱；收款的商品都是這一個才符合",
      list: { name: "stripe_products", item: "name", about: "帳上 Stripe 收款的商品：名稱（最近一筆收款上的名稱）和幾筆收款" },
    },
  }),
  direction: {
    label: msg("方向"),
    columns: { direction: msg("方向") },
    narrowsOnly: true,
    input: { kind: "pick", name: "direction" },
    parse: (form) => {
      const d = str(form.direction) || null;
      if (d && !Object.hasOwn(DIRECTION_LABEL, d)) throw new LedgerError("方向只能是流出或流入");
      return { direction: d as RuleConditions["direction"] };
    },
    isSet: (r) => r.direction != null,
    matches: (r, txn) => (r.direction === "in" ? txn.amount_cents > 0 : txn.amount_cents < 0),
    describe: (r) => say(DIRECTION_IS[r.direction!]),
    choices: async () => Object.entries(DIRECTION_LABEL).map(([value, name]) => ({ value, name: say(name) })),
    ai: { fields: { direction: z.enum(["in", "out", ""]).optional().describe("out 流出、in 流入") }, how: "direction：out 流出、in 流入" },
  },
  amount: {
    label: msg("金額範圍"),
    columns: { amount_min_cents: msg("金額下限"), amount_max_cents: msg("金額上限") },
    narrowsOnly: true,
    input: {
      kind: "range",
      bounds: [
        { name: "amount_min", label: msg("金額下限（美元，選填）"), column: "amount_min_cents" },
        { name: "amount_max", label: msg("金額上限（美元，選填）"), column: "amount_max_cents" },
      ],
    },
    parse: (form) => ({ amount_min_cents: money(form.amount_min), amount_max_cents: money(form.amount_max) }),
    problem: (r) =>
      r.amount_min_cents != null && r.amount_max_cents != null && r.amount_min_cents > r.amount_max_cents ? new LedgerError("金額下限不能大於上限") : null,
    isSet: (r) => r.amount_min_cents != null || r.amount_max_cents != null,
    // Either direction: the bounds are on the amount without its sign.
    matches: (r, txn) => {
      const abs = Math.abs(txn.amount_cents);
      return (r.amount_min_cents == null || abs >= r.amount_min_cents) && (r.amount_max_cents == null || abs <= r.amount_max_cents);
    },
    describe: ({ amount_min_cents: min, amount_max_cents: max }) =>
      min != null && max != null
        ? say("金額在 {min} 到 {max} 之間", { min: fmtMoney(min), max: fmtMoney(max) })
        : min != null ? say("金額至少 {min}", { min: fmtMoney(min) }) : say("金額不超過 {max}", { max: fmtMoney(max!) }),
    ai: { fields: { amount_min_cents: aiCents("金額下限，美分"), amount_max_cents: aiCents("金額上限，美分") }, how: "美分，不分正負", off: "金額給 null" },
  },
} satisfies Record<string, Condition>;

export type ConditionKey = keyof typeof RULE_CONDITIONS;
const ENTRIES = Object.entries(RULE_CONDITIONS) as [ConditionKey, Condition][];

/** A 規則's conditions from the form. Throws LedgerError on the values its conditions cannot take. */
export const conditionsFromForm = (form: Form): RuleConditions => Object.assign({ ...NO_CONDITIONS }, ...readParts(...ENTRIES.map(([, c]) => () => c.parse(form))));

/** The form's fields for one condition's input, as they show r's values; the field of a column r does not have is left out. */
function inputValues(input: ConditionInput, r: Partial<RuleConditions>): Record<string, string> {
  const field = (name: string, column: Column, empty = "") => {
    const v = r[column];
    return v === undefined ? {} : { [name]: v === null ? empty : typeof v === "number" ? fmtDollars(v) : v };
  };
  switch (input.kind) {
    case "text":
      return { ...field(input.type, input.type, "contains"), ...field(input.value, input.value) };
    case "pick":
      return field(input.name, input.name);
    case "range":
      return Object.assign({}, ...input.bounds.map((b) => field(b.name, b.column)));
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

/** Why a 規則 with these conditions cannot be saved, or null: it needs one that picks transactions out, and each has to hold together. */
export const conditionsProblem = (r: RuleConditions): LedgerError | null =>
  allOf([
    picksOut(r) ? null : new LedgerError(msg("至少要設一個條件：{names}", { names: listOf(ENTRIES.filter(([, c]) => !c.narrowsOnly).map(([, c]) => c.label), "或") })),
    ...ENTRIES.map(([, c]) => c.problem?.(r)),
  ]);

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

/** The 規則 as a sentence, a piece for each condition it sets. choices turn IDs into the names the form shows. */
export const describeConditions = (r: RuleConditions, choices?: RuleChoices): string[] =>
  ENTRIES.filter(([, c]) => c.isSet(r)).map(([k, c]) => c.describe(r, choices?.[k] ?? [])).map((piece, i) => (i ? piece : capital(piece)));

/** The whole 規則 in one line: 對象等於「GITHUB」，且 方向是流出，且 金額不超過 $50.00. */
export const describeRule = (r: RuleConditions, choices?: RuleChoices) => describeConditions(r, choices).join(say("，且 "));

/**
 * The label 紀錄 shows a change of each condition column under, in the order the conditions read. The 規則
 * vocabulary of the audit module (src/lib/audit.ts) is built on it. That every column has one is checked in
 * test/rule-conditions.test.ts: the compiler cannot see through the merge.
 */
export const CONDITION_COLUMN_LABEL = Object.assign({}, ...ENTRIES.map(([, c]) => c.columns)) as Record<Column, Message>;

// ---- the conditions as the AI 指令's 規則 tools take them and speak of them: only the ones with an `ai` part ----
// What an AI is told of them is in Chinese, as the rest of its instructions.

const nameOf = (c: Condition) => inLang("zh-Hant", () => say(c.label));
/** xs as 「A、B和C」 between two texts; nothing when there is none. */
const andList = (before: string, xs: string[], after = "") => (xs.length ? `${before}${inLang("zh-Hant", () => say(listOf(xs, "和")))}${after}` : "");
/** Conditions in words, the ones that only narrow last, between two texts. */
const listed = <C extends Condition>(cs: C[], word: (c: C) => string, before: string, after?: string) =>
  cs.filter((c) => !c.narrowsOnly).map(word).join("、") + andList(before, cs.filter((c) => c.narrowsOnly).map(word), after);

/** The conditions, for text that lists them: 對象、描述、…、卡片，加上方向和金額範圍. */
export const CONDITION_LIST = listed(ENTRIES.map(([, c]) => c), nameOf, "，加上");

const FOR_AI = ENTRIES.flatMap(([key, c]) => (c.ai ? [{ ...c, key, ai: c.ai }] : []));
const NOT_FOR_AI = ENTRIES.filter(([, c]) => !c.ai).map(([, c]) => nameOf(c));

export const AI_CONDITIONS = {
  /** What propose_rule and propose_rule_edit take for them. The type does not name them: `aiConditionsForm` reads them. */
  fields: Object.assign({}, ...FOR_AI.map((c) => c.ai.fields)) as Record<never, z.ZodType>,
  /** Their labels, as in CONDITION_LIST. */
  list: listed(FOR_AI, nameOf, "，加上"),
  /** Each with how it is given: 對象（payee_value，…）、…；方向（…）和金額範圍（…）只能縮小範圍. */
  how: listed(FOR_AI, (c) => (c.ai.how ? `${nameOf(c)}（${c.ai.how}）` : nameOf(c)), "；", "只能縮小範圍"),
  /** The sentence that names the others, which it cannot set; empty when there are none. */
  cannot: andList("", NOT_FOR_AI, `${["這個", "這兩個"][NOT_FOR_AI.length - 1] ?? "這些"}條件你不能設，負責人可以在卡片上選。`),
  /** How propose_rule_edit takes one off. */
  off: ["文字條件給空字串", ...FOR_AI.flatMap((c) => c.ai.off ?? [])].join("、"),
  /** The lists list_rules gives of their values. */
  lists: FOR_AI.flatMap((c) => (c.ai.list ? [{ condition: c.key, ...c.ai.list }] : [])),
};

/**
 * The form's fields for the conditions the AI gave, so that they are read and checked as the owner's are; a field it did
 * not give is left out. Throws LedgerError on a value a condition cannot take.
 */
export async function aiConditionsForm(db: D1Database, given: Record<string, unknown>): Promise<Record<string, string>> {
  const form: Record<string, string> = {};
  for (const c of FOR_AI) {
    const own = Object.fromEntries(Object.keys(c.ai.fields).filter((k) => given[k] !== undefined).map((k) => [k, given[k]]));
    if (!Object.keys(own).length) continue;
    Object.assign(form, inputValues(c.input, c.ai.columns ? c.ai.columns(own, (await c.choices?.(db)) ?? []) : own));
  }
  return form;
}
