// Reading the web forms. What a form sends is text, a file or nothing; a value read here is trimmed text.
//
// A field is described once, beside the rule it states: its name in the page's words, its limits, and what leaving it
// empty means. Whoever needs one of those takes it from the description: the page's control (`input`), the check a write
// runs whoever calls it (`problem`), the form's value (`read`) and what a tool of the AI may give for it (`schema`). So a
// limit the page states is one the server holds, and a refusal names the field as the page does.
import { z } from "zod";
import { msg, say, toSay, type Label, type Message } from "../i18n";
import { LedgerError, allOf } from "./errors";
import { bizDate, isDay, parseDollars } from "./util";

export type Form = Record<string, unknown>;

/**
 * A field's text, trimmed; "" when it was not sent or is not text. A line break is one character, as it is on the page
 * and in its `maxlength`: a browser sends each as two.
 */
export const str = (v: unknown) => (typeof v === "string" ? v.replace(/\r\n?/g, "\n").trim() : "");

/** The same, with none at all as null. */
export const optional = (v: unknown) => str(v) || null;

/** A checkbox: the form sends "1" or "0" (a hidden field beside it); undefined, leave it as it is, when it was not sent. */
export const checkbox = (v: unknown) => (v === undefined ? undefined : str(v) === "1");

/** A day that exists, as YYYY-MM-DD, of a tool the AI calls (the words are what it reads back). */
export const DAY = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { error: () => say("日期格式是 YYYY-MM-DD"), abort: true })
  .refine(isDay, { error: () => say("沒有這一天") });

/** A field of a form: what it is called, and its value, or the LedgerError that names it. */
export interface FormField<T> {
  label: Message;
  read(v: unknown): T;
}

/** `v` when nothing is wrong with it. */
function checked<T>(v: T, problem: LedgerError | null): T {
  if (problem) throw problem;
  return v;
}

/** Text of at most `max` characters; "" when it is left empty, which a `required` one cannot be. */
export function textField(name: Label, max: number, { required = false } = {}) {
  const label = toSay(name);
  /** Why `v` cannot be its value, or null. */
  const problem = (v: string | null | undefined): LedgerError | null => {
    if (!(required && !v?.trim()) && (v ?? "").length <= max) return null;
    return new LedgerError(required ? msg("{label}要填，最多 {max} 字", { label, max }) : msg("{label}最多 {max} 字", { label, max }));
  };
  return {
    label, max, problem,
    input: { maxlength: max, required },
    read: (v: unknown): string => checked(str(v), problem(str(v))),
    schema: z.string().max(max),
  };
}

/**
 * A number from `min` to `max`, whole unless `integer` is false. `empty`: what leaving it empty means; without it an
 * empty one is refused. Only plain digits are a number: nothing is taken as 0.
 */
export function numberField(name: Label, { min, max, integer = true, empty }: { min: number; max: number; integer?: boolean; empty?: number }) {
  const label = toSay(name);
  const problem = (n: number): LedgerError | null =>
    n >= min && n <= max && (!integer || Number.isInteger(n))
      ? null
      : new LedgerError(integer ? msg("{label}要是 {min} 到 {max} 的整數", { label, min, max }) : msg("{label}要是 {min} 到 {max} 的數字", { label, min, max }));
  const required = empty === undefined;
  const number = integer ? z.number().int() : z.number();
  return {
    label, min, max, problem,
    input: integer
      ? { type: "number", min: String(min), max: String(max), required, placeholder: empty?.toString() }
      : { type: "text", inputmode: "decimal" as const, required, placeholder: empty?.toString() },
    read: (v: unknown): number => {
      const s = str(v);
      if (!s && empty !== undefined) return empty;
      const n = /^(\d+\.?\d*|\.\d+)$/.test(s) ? Number(s) : NaN;
      return checked(n, problem(n));
    },
    schema: number.min(min).max(max),
  };
}

/** A day that exists (YYYY-MM-DD); left empty it is `empty`, or refused without one. One of the `past` is not after today. */
export function dayField(name: Label, { empty, past = false }: { empty?: ""; past?: boolean } = {}) {
  const label = toSay(name);
  /** Why `day` cannot be its value as of `today`, or null. */
  const problem = (day: string, today = bizDate()): LedgerError | null => (past && day > today ? new LedgerError(msg("{label}不能是未來", { label })) : null);
  return {
    label, problem,
    read: (v: unknown): string => {
      const s = str(v);
      if (!s && empty !== undefined) return empty;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new LedgerError(msg("{label}：格式是 YYYY-MM-DD", { label }));
      return checked(s, isDay(s) ? problem(s) : new LedgerError(msg("{label}：沒有這一天", { label })));
    },
  };
}

/** An amount over zero in US dollars, in cents. */
export const moneyField = (name: Label): FormField<number> => {
  const label = toSay(name);
  return {
    label,
    read: (v) => {
      const cents = parseDollars(str(v));
      if (cents == null || cents <= 0) throw new LedgerError(msg("{label}格式不對，請輸入正數，例如 49.00", { label }));
      return cents;
    },
  };
};

/** One of `options`, which the page lists; left empty it is `empty`, or refused without one. */
export function choiceField<const T extends string | number>(name: Label, options: readonly T[], { empty }: { empty?: NoInfer<T> } = {}) {
  const label = toSay(name);
  const wrong = () => new LedgerError(msg("{label}不對", { label }));
  return {
    label,
    /** Whether `v` is one of them. */
    has: (v: unknown): v is T => (options as readonly unknown[]).includes(v),
    problem: (v: unknown): LedgerError | null => ((options as readonly unknown[]).includes(v) ? null : wrong()),
    read: (v: unknown): T => {
      const s = str(v);
      if (!s && empty !== undefined) return empty;
      const hit = options.find((o) => String(o) === s);
      if (hit === undefined) throw wrong();
      return hit;
    },
  };
}

/** The code of one of a list only the ledger knows (a 分類, an 帳戶): the write says whether there is one like it. */
export const pickField = (name: Label): FormField<string> => {
  const label = toSay(name);
  return { label, read: (v) => checked(str(v), str(v) ? null : new LedgerError(msg("要選一個{label}", { label }))) };
};

/** What each part of a form reads as, in order, or one refusal that says everything wrong with them. */
export function readParts<const R extends readonly (() => unknown)[]>(...parts: R): { -readonly [K in keyof R]: ReturnType<R[K]> } {
  const problems: LedgerError[] = [];
  const values = parts.map((read) => {
    try {
      return read();
    } catch (e) {
      if (!(e instanceof LedgerError)) throw e;
      problems.push(e);
    }
  });
  return checked(values as { -readonly [K in keyof R]: ReturnType<R[K]> }, allOf(problems));
}

type Fields = Record<string, FormField<unknown>>;
type Values<F extends Fields> = { [K in keyof F]: ReturnType<F[K]["read"]> };

/** `fields` read from a form by name: their values, or one refusal that says everything wrong with them. */
export const readForm = <F extends Fields>(b: Form, fields: F): Values<F> =>
  Object.fromEntries(readParts(...Object.entries(fields).map(([name, f]) => () => [name, f.read(b[name])] as const))) as Values<F>;

/** The same for those of `fields` the form sent: one it did not send is to be left as it is. */
export const readSent = <F extends Fields>(b: Form, fields: F): Partial<Values<F>> =>
  readForm(b, Object.fromEntries(Object.entries(fields).filter(([name]) => b[name] !== undefined))) as Partial<Values<F>>;
