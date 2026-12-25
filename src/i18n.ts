// The languages the pages and the mails can be read in, and how a text gets to be in one of them.
//
// The code is written with its texts in Traditional Chinese, and a text is its own key: say("還沒有交易") is that text in
// the language of whoever is reading. src/i18n/ has a file for each other language, with every text in it. A text that is
// not in all of them does not compile, so nothing can be left in one language only; test/translations.test.mjs reads what
// they say. To add a language: a line in LANGS, a file like en.ts named in TEXTS, and how it is written in that test.
//
// The language is the owner's setting (settings.language, the switch in the sidebar). It is not passed around: whatever
// runs for someone runs inside inLang (a request: src/app.tsx; the daily schedule and the Workflows: their own start).
//
// - Shown now: say, and rich where the text has elements in it (a link in the middle of a sentence).
// - Said later (a refusal, a label in a list, a 警示): a Message, made with msg, labels or listOf. It is not a string, so it
//   cannot get onto a page without say.
// - Kept in the database: a column written with stored(), and read with said(), or kept() to put it into another text. It
//   is then in the language of the day it is read, not of the day it was written. A column that has data too (the name of
//   a 會計科目: the ledger's or the owner's) is written with stored() whatever goes into it.
// - What the owner, a bank or an AI wrote is data: it goes into a text as a value, and is never translated. A column that
//   has only data is not read with said(): the data can look like a text of ours, or like what stored() writes.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Child } from "hono/jsx";
import { de } from "./i18n/de";
import { en } from "./i18n/en";
import { es } from "./i18n/es";
import { fr } from "./i18n/fr";
import { ja } from "./i18n/ja";
import { ko } from "./i18n/ko";
import { ptBR } from "./i18n/pt-BR";
import { zhHans } from "./i18n/zh-Hans";

/** The languages, each by its own name. The first is the one the code is written in, and the default. */
export const LANGS = {
  "zh-Hant": "繁體中文", "zh-Hans": "简体中文", en: "English", ja: "日本語", ko: "한국어",
  es: "Español", "pt-BR": "Português (Brasil)", fr: "Français", de: "Deutsch",
} as const;
export type Lang = keyof typeof LANGS;
const SOURCE = "zh-Hant";

/**
 * A text of the pages or mails, as the code has it. {name} is a value put into it, <a>…</a> an element around a part of
 * it. Where one word is two in another language, a note after ## tells them apart ("帳戶##一個"); it is never shown.
 */
export type Text = keyof typeof en;

/** Each language's texts. A translation has the same names and elements, in any order; {n|month|months} picks the form for n */
const TEXTS: Record<Exclude<Lang, typeof SOURCE>, Record<Text, string>> = { "zh-Hans": zhHans, en, ja, ko, es, "pt-BR": ptBR, fr, de };

type Names<S extends string> = S extends `${string}{${infer N}}${infer Rest}` ? N | Names<Rest> : never;
type Elements<S extends string> = S extends `${string}</${infer N}>${infer Rest}` ? N | Elements<Rest> : never;

/** A text that is whole as it is, with no value to put into it: a label, a title */
export type Label = { [K in Text]: [Names<K> | Elements<K>] extends [never] ? K : never }[Text];

/** Something said to the owner, in no language yet. `of`: a list, with the text between its items */
export interface Message {
  readonly text: Text;
  readonly with?: Readonly<Record<string, Value>>;
  readonly of?: readonly Value[];
}

/** What can be put into a text: a string or a number as it is, a Message in the language of the text around it */
export type Value = string | number | Message;

/** What a function takes that says it later: a label as the code writes it, or a Message with values in it */
export type Said = Label | Message;

type With<K extends Text, V = Value> = { [N in Names<K>]: V };
type Given<K extends Text> = [Elements<K>] extends [never] ? ([Names<K>] extends [never] ? [] : [values: With<K>]) : [never];

// ---- The language ----

const current = new AsyncLocalStorage<Lang>();

/** The language what runs now is read in */
export const lang = (): Lang => current.getStore() ?? SOURCE;

/** Runs `fn`, and all it starts, in a language (the default, when it is one there is not) */
export const inLang = <T>(l: Lang, fn: () => T): T => current.run(Object.hasOwn(LANGS, l) ? l : SOURCE, fn);

/**
 * A language with the script it is written in, which a tag can leave to its region: zh-TW is Chinese in traditional
 * characters, zh-CN and zh in simplified ones. "" for what is no language (a client can send anything)
 */
function written(tag: string): string {
  try {
    const { language, script } = new Intl.Locale(tag).maximize();
    return `${language}-${script}`;
  } catch {
    return "";
  }
}
const WRITTEN = new Map((Object.keys(LANGS) as Lang[]).map((l) => [written(l), l]));

/** The first language of a browser (its Accept-Language) that there is, for a page shown before the settings are read */
export function browserLang(accepted: string | undefined): Lang {
  const wanted = (accepted ?? "").split(",", 20).map((part) => {
    const [tag, q] = part.trim().toLowerCase().split(/\s*;\s*q=/);
    return { tag, q: q === undefined ? 1 : Number(q) || 0 };
  });
  for (const { tag } of wanted.sort((a, b) => b.q - a.q)) {
    const hit = WRITTEN.get(written(tag));
    if (hit) return hit;
  }
  return SOURCE;
}

// ---- Said now ----

const isText = (s: string): s is Text => Object.hasOwn(en, s);

/** A text in the language of now. One a later version no longer has stays in the words it was written in */
const words = (text: Text): string => {
  const l = lang();
  return l !== SOURCE && isText(text) ? TEXTS[l][text] : text.split("##")[0];
};

const FORMS = ["zero", "one", "two", "few", "many", "other"] as const;
/**
 * Which of the forms after {n| is the one for n as it is written (1 month, 1.0 months): a language has some of FORMS, and
 * gives them in that order. The last is also for what it leaves out: Spanish, French and Portuguese have a "many" for
 * whole millions, which nothing here counts.
 */
function formFor(n: unknown, forms: string[]): string {
  const rules = new Intl.PluralRules(lang(), { minimumFractionDigits: String(n).split(".")[1]?.length ?? 0 });
  const has = new Set(rules.resolvedOptions().pluralCategories);
  return forms[FORMS.filter((f) => has.has(f)).indexOf(rules.select(Number(n)))] ?? forms[forms.length - 1];
}

const NAME = /\{(\w+)(?:\|([^}]*))?\}/g;
/** What a source left out although its type promises it (null) reads as nothing: a page must not fail over it */
const valueText = (v: Value | null | undefined): string => (typeof v === "object" && v !== null ? say(v) : String(v ?? ""));
const fill = (words: string, values: Readonly<Record<string, Value>> = {}): string =>
  words.replace(NAME, (_, name: string, forms?: string) => (forms === undefined ? valueText(values[name]) : formFor(values[name], forms.split("|"))));

/** What a Message says, or a text with its values, in the language of now */
export function say(message: Message): string;
export function say<K extends Text>(text: K, ...values: Given<K>): string;
export function say(said: Text | Message, values?: Readonly<Record<string, Value>>): string {
  if (typeof said === "string") return fill(words(said), values);
  return said.of ? row(said.of.map(valueText), said.text) : fill(words(said.text), said.with);
}

const LAST: { [T in Text]?: "conjunction" | "disjunction" } = { "和": "conjunction", "或": "disjunction" };
function row(items: string[], between: Text): string {
  const type = LAST[between];
  if (!type) return items.join(words(between));
  const parts = new Intl.ListFormat(lang(), { type }).formatToParts(items).map((p) => p.value);
  // 和 and 或 have a space on the side of a word in Latin letters, as the Chinese texts have everywhere
  return parts.map((p, i) => (p === between ? `${/\w$/.test(parts[i - 1]) ? " " : ""}${p}${/^\w/.test(parts[i + 1]) ? " " : ""}` : p)).join("");
}

/**
 * A text with elements in it, for a page: rich("到<a>設定</a>改", { a: (x) => <a href="/settings">{x}</a> }). Its values can be
 * elements too.
 */
export function rich<K extends Text>(text: K, parts: With<K, Child | Message> & { [E in Elements<K>]: (inner: Child) => Child }): Child {
  const given = parts as Record<string, Child | Message | ((inner: Child) => Child)>;
  const between = (s: string): Child =>
    s.split(/(\{\w+(?:\|[^}]*)?\}|<(\w+)>.*?<\/\2>)/s).flatMap((piece, i): Child[] => {
      if (i % 3 === 2 || !piece) return []; // The element's name, which split gives after each piece
      if (i % 3 === 0) return [piece];
      const element = /^<(\w+)>(.*)<\/\1>$/s.exec(piece);
      if (element) return [(given[element[1]] as (inner: Child) => Child)(between(element[2]))];
      const [, name, forms] = [...piece.matchAll(NAME)][0];
      const v = given[name] as Child | Message;
      if (forms !== undefined) return [formFor(v, forms.split("|"))];
      return [isMessage(v) ? say(v) : v];
    });
  return between(words(text));
}

/** A name without what a page puts into it: 確認全部有把握的（{n} 筆）, 確認調整為 {code} */
const bare = (name: string) => name.replace(/ ?[（(][^（）()]*\{[^（）()]*[）)]| \{[^}]*\}$/g, "");

/**
 * The names on the pages that a text in Chinese speaks of, each with the words the pages have for it now: how an AI, whose
 * instructions are in Chinese, is told what the owner sees. A name that has other words in one place comes with its note
 * too: 關帳 is "Closing", 關帳##按鈕 "Close month". None while the pages are in Chinese.
 */
export function wordsIn(chinese: string): [name: string, words: string][] {
  if (lang() === SOURCE) return [];
  return (Object.keys(en) as Text[]).flatMap((k): [string, string][] => {
    const [whole, note] = k.split("##");
    const [name, here, inEnglish] = [bare(whole), bare(words(k)).replace(/\{[^}]*\}/g, "…"), bare(en[k])];
    if (/[{<]/.test(name) || name.length < 2 || here === name || !chinese.includes(name)) return [];
    // No names: a part of a sentence (its English starts in lower case; not every language has capitals), and what 紀錄
    // says was done (修改 is "Changed" there)
    if (inEnglish !== capital(inEnglish) || note === "紀錄") return [];
    // The name by itself (收據) goes before the same with a number (收據 {n})
    if (name !== whole && isText(name)) return [];
    return note && words(whole as Text) === here ? [] : [[note ? `${name}##${note}` : name, here]];
  });
}

// ---- Said later ----

/** A text with its values, to be said later: a refusal, a 警示, a name in a list */
export const msg = <K extends Text>(text: K, ...values: Given<K>): Message => (values[0] ? { text, with: values[0] } : { text });

/** A label as a Message; a Message as it is */
export const toSay = (s: Said): Message => (typeof s === "string" ? { text: s } : s);

/** The names of a fixed list, by its keys */
export const labels = <K extends string>(names: Record<K, Label>): Record<K, Message> =>
  Object.fromEntries(Object.entries<Label>(names).map(([k, text]) => [k, { text }])) as Record<K, Message>;

/** Several things in a row, with a text between them; 和 and 或 only before the last (A、B 和 C) */
export const listOf = (of: readonly Value[], between: "、" | "；" | "・" | "和" | "或" = "、"): Message => ({ text: between, of });

type Part = string | null | undefined | false;
const MONTHS = ["1 月", "2 月", "3 月", "4 月", "5 月", "6 月", "7 月", "8 月", "9 月", "10 月", "11 月", "12 月"] as const satisfies readonly Label[];
/** A month of the year (1 to 12) in short, for now: 「3 月」, "Mar" */
export const monthName = (month: number): string => words(MONTHS[month - 1]);

/** Facts in a row, for now: 「Checking・GITHUB.COM」. What is empty is left out */
export const dots = (...facts: Part[]): string => facts.filter(Boolean).join(words("・"));
/** Words that start a line: with a capital letter, where they are in a language that has them */
export const capital = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1);
/** Sentences one after the other, for now: no space between them in Chinese, one in English. What is empty is left out */
export const sentences = (...parts: Part[]): string => parts.filter(Boolean).join(words("##句間"));

/** The name of `key` in a fixed list, for now: the key itself when the list does not have it, "" for one it has no name for */
export function named(names: Readonly<Record<string, Message | null>>, key: string | null | undefined): string {
  if (key == null || !Object.hasOwn(names, key)) return key ?? "";
  const name = names[key];
  return name ? say(name) : "";
}

/** The same value with each string from outside no longer than `max` (an error can quote a whole answer) */
export function cut<V extends Value>(v: V, max: number): V {
  if (typeof v === "string") return (v.length > max ? `${v.slice(0, max)}…` : v) as V;
  if (typeof v !== "object") return v;
  const inside = v.with && Object.fromEntries(Object.entries(v.with).map(([k, x]) => [k, cut(x, max)]));
  return { ...v, ...(inside && { with: inside }), ...(v.of && { of: v.of.map((x) => cut(x, max)) }) };
}

// ---- Kept ----

const isValue = (v: unknown): v is Value => v === null || typeof v === "string" || typeof v === "number" || isMessage(v);
/** Whether it is a Message through and through, so that say() can say it: it may come from the database, or be an element of a page */
function isMessage(v: unknown): v is Message {
  if (typeof v !== "object" || v === null || !("text" in v) || typeof v.text !== "string") return false;
  return Object.entries(v).every(([k, x]: [string, unknown]) =>
    k === "text" ? true : k === "of" ? Array.isArray(x) && x.every(isValue) : k === "with" && typeof x === "object" && x !== null && !Array.isArray(x) && Object.values(x).every(isValue));
}

/** What to write in the database, for said() to read. Data comes back as it was, also when it looks like a text of ours */
export function stored(v: Value): string {
  if (typeof v === "string") return kept(v) === v ? v : JSON.stringify(listOf([v]));
  if (typeof v !== "object") return String(v);
  return v.with || v.of ? JSON.stringify(v) : v.text;
}

/** What stored() wrote, to put into another text: a Message, or data as it is (no text with a {name} in it is written without its values) */
export function kept(column: string): Value {
  if (isText(column) && !/[{<]/.test(column)) return { text: column };
  if (!column.startsWith('{"text":')) return column;
  try {
    const v: unknown = JSON.parse(column);
    return isMessage(v) ? v : column;
  } catch {
    return column;
  }
}

/** What stored() wrote, in the language of now */
export const said = (column: string): string => valueText(kept(column));
