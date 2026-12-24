// What an adapter with an output schema (分類) asks an AI, and the ways an answer can fail. Each call module
// (src/ai/claude.ts, src/ai/openai.ts) answers it and describes itself as a `PrimaryAi`; the adapters only write the
// prompt and the schema.
import type { z } from "zod";
import type { Env } from "../env";
import { labels, listOf, msg } from "../i18n";
import { Failure, LedgerError } from "../lib/errors";

/** One question with a structured answer: a system prompt, one user message, and the shape the answer must have. */
export interface Ask<T> {
  system: string;
  user: string;
  output: z.ZodType<T>;
  /** How hard the model thinks: `low` for a batch of routine 分類, `medium` for a judgment over many payees */
  effort: "low" | "medium";
  /** How long one attempt may take */
  timeoutMs: number;
}

/** Sends one question and returns the answer checked against its schema, with the model that answered. */
export type AskAi = <T>(q: Ask<T>) => Promise<{ model: string; output: T }>;

/** The variables of `Env` that hold text: the API keys and the model names. */
type EnvText = { [K in keyof Env]-?: Env[K] extends string | undefined ? K : never }[keyof Env];

/**
 * A provider that can be the primary AI (ADR 0002), as its call module describes it: how 設定 names it, the secret it
 * needs, the model it uses and how to ask it. src/ai.ts lists them and picks one by the setting `ai_provider`.
 */
export interface PrimaryAi {
  /** How 設定's list of providers names it */
  label: string;
  /** How the 設定 page's line about models names it */
  name: string;
  /** The secret it needs: without it every call fails before anything is sent */
  key: EnvText;
  /** The wrangler.jsonc variable that names its model, and the model when that is empty */
  model: { variable: EnvText; default: string };
  /** Its answer to a question with an output schema, for this environment */
  ask: (env: Env) => AskAi;
}

/** The model a provider uses in this environment. */
export const modelIn = (env: Env, p: PrimaryAi): string => env[p.model.variable] || p.model.default;

/** The errors an answer can end in, worded once for every adapter and every page that shows them. */
export const AI_FAILED = labels({
  refusal: "AI 拒絕回答這個請求",
  truncated: "AI 的回答太長被截斷了",
  malformed: "AI 回傳的內容不完整",
  /** The request was tried twice and neither answered in time */
  timeout: "AI 太久沒有回應",
});

/** An answer that came back but cannot be used; `why` lets a caller add what the owner can do about it. */
export class AiFailedError extends LedgerError {
  constructor(public why: keyof typeof AI_FAILED) {
    super(AI_FAILED[why]);
  }
}

export const aiFailed = (why: keyof typeof AI_FAILED) => new AiFailedError(why);

/** What reads as an error code (`invalid_api_key`, `billing_error`). */
const ERROR_CODE = /^[\w.-]{1,60}$/;

/**
 * A provider answered with an HTTP error: its status, and the provider's codes for why. Never the provider's message,
 * since this one is stored and shown: OpenAI's can quote part of the key, and a gateway's can be a whole page. A code
 * that does not read as one is left out for the same reason.
 */
export function httpFailed(provider: Pick<PrimaryAi, "name">, status: number, ...codes: unknown[]): Error {
  const why = codes.filter((c): c is string => typeof c === "string" && ERROR_CODE.test(c));
  const says = msg("{name} 回應 HTTP {status}", { name: provider.name, status });
  return new Failure(why.length ? msg("{name}（{note}）", { name: says, note: listOf(why) }) : says);
}
export const missingKey = (name: string) => new LedgerError(msg("沒有設定 {name}", { name }));
