// The one place OpenAI is called and described, when 設定 names it the primary AI (ADR 0002, ADR 0008). It answers what
// Claude answers (src/ai/claude.ts): a question with an output schema (分類) with the same prompt, schema and
// errors, and one request of the AI 指令's tool loop (the loop itself is src/command/openai.ts). Plain `fetch` to the
// Responses API: one endpoint does not need the SDK as a dependency. Nothing is kept at OpenAI (`store: false`).
import { z } from "zod";
import type { Env } from "../env";
import { aiFailed, httpFailed, missingKey, modelIn, type Ask, type AskAi, type PrimaryAi } from "./ask";

/** OpenAI as 設定 offers it for the primary AI (分類, the AI 指令). */
export const OPENAI: PrimaryAi = {
  label: "OpenAI",
  name: "OpenAI",
  key: "OPENAI_API_KEY",
  model: { variable: "OPENAI_MODEL", default: "gpt-6.2-sol" },
  ask: (env) => openai(env).ask,
};

const BASE_URL = "https://api.openai.com/v1";

/**
 * An item of a Responses API answer's `output`, as far as it is read here: a message (`content`), a function call
 * (`call_id`, `name`, `arguments` as JSON text) or a reasoning item. Each is kept whole and sent back as it came.
 */
export interface OpenAiOutput {
  type: string;
  content?: { type: string; text?: string }[];
  call_id?: string;
  name?: string;
  arguments?: string;
}

/** A Responses API answer, as far as it is read here. */
export interface OpenAiResponse {
  model: string;
  status: string;
  incomplete_details?: { reason?: string } | null;
  output: OpenAiOutput[];
}

/** A function the model may call, as the Responses API describes one. */
export interface OpenAiFunction {
  type: "function";
  name: string;
  description: string;
  parameters: unknown;
  strict: boolean;
}

/** One request of a tool loop: the whole conversation so far (nothing is kept at OpenAI) and the functions it may call. */
export interface OpenAiTurn {
  system: string;
  tools: OpenAiFunction[];
  input: unknown[];
  effort: "low" | "medium";
  timeoutMs: number;
}

export interface OpenAi {
  /** One question with a structured answer (分類). */
  ask: AskAi;
  /** One request of a tool loop (AI 指令). A refusal, a cut-off answer or a timeout throws; anything else is the caller's. */
  turn: (t: OpenAiTurn) => Promise<OpenAiResponse>;
}

/**
 * A JSON Schema from Zod, as OpenAI takes it: no `const` (Zod writes one for each literal, e.g. the 3 or 12 of
 * repeat_months; strict mode refuses it) and no `$schema`. Every object from Zod already lists its properties and
 * forbids others; an optional property stays optional, which only a schema that is not strict allows.
 */
export function openAiSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(openAiSchema);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "$schema") continue;
    if (k === "const") out.enum = [v];
    // Property names are data, not keywords: only their schemas are rewritten
    else if (k === "properties") out.properties = Object.fromEntries(Object.entries(v as object).map(([name, s]) => [name, openAiSchema(s)]));
    else out[k] = openAiSchema(v);
  }
  return out;
}

/** Whether a failed request is worth one more try, as the Anthropic SDK does for Claude. */
const retryable = (status: number) => status === 408 || status === 409 || status === 429 || status >= 500;

/** A request that ran out of time (`AbortSignal.timeout`), as `fetch` reports it: a DOMException, not always an Error. */
const timedOut = (e: unknown) => typeof e === "object" && e !== null && "name" in e && (e.name === "TimeoutError" || e.name === "AbortError");

/** The parts of every message in an answer. */
const contentOf = (r: OpenAiResponse) => r.output.filter((o) => o.type === "message").flatMap((o) => o.content ?? []);

/** OpenAI for this environment. Without `OPENAI_API_KEY` each call fails when it is made, before anything is sent. */
export function openai(env: Env): OpenAi {
  const post = async (apiKey: string, body: unknown, timeoutMs: number): Promise<Response> => {
    const send = () =>
      fetch(`${env.OPENAI_BASE_URL || BASE_URL}/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    // A network error or a timeout on the first try is retried; the second try's error is the one reported
    const first = await send().catch(() => null);
    if (first && !retryable(first.status)) return first;
    return send().catch((e: unknown) => {
      throw timedOut(e) ? aiFailed("timeout") : e;
    });
  };

  /**
   * One request with the model, the output limit and `store: false` every request has. A refusal or a cut-off answer
   * throws, checked before the content is read: a cut-off answer is not malformed, it is too long.
   */
  const request = async (body: Record<string, unknown>, timeoutMs: number): Promise<OpenAiResponse> => {
    const apiKey = env[OPENAI.key];
    if (!apiKey) throw missingKey(OPENAI.key);
    // Not kept on OpenAI's side for later retrieval
    const res = await post(apiKey, { model: modelIn(env, OPENAI), max_output_tokens: 16000, ...body, store: false }, timeoutMs);
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: { code?: unknown } } | null;
      throw httpFailed(OPENAI, res.status, body?.error?.code);
    }
    const r = (await res.json()) as OpenAiResponse;
    if (r.status === "incomplete") throw aiFailed(r.incomplete_details?.reason === "content_filter" ? "refusal" : "truncated");
    if (contentOf(r).some((c) => c.type === "refusal")) throw aiFailed("refusal");
    return r;
  };

  return {
    ask: async <T>(q: Ask<T>) => {
      const r = await request(
        {
          instructions: q.system,
          input: q.user,
          reasoning: { effort: q.effort },
          text: { format: { type: "json_schema", name: "answer", strict: true, schema: openAiSchema(z.toJSONSchema(q.output)) } },
        },
        q.timeoutMs,
      );
      const text = contentOf(r).find((c) => c.type === "output_text")?.text;
      try {
        if (r.status !== "completed" || text === undefined) throw new Error("no answer");
        return { model: r.model, output: q.output.parse(JSON.parse(text)) };
      } catch {
        throw aiFailed("malformed");
      }
    },
    turn: async (t) => {
      const r = await request(
        {
          instructions: t.system,
          input: t.input,
          tools: t.tools,
          reasoning: { effort: t.effort },
          // With nothing stored, a reasoning item comes back with its content encrypted, and only that copy, sent back
          // unchanged, lets the model go on from it after a function call or in the next turn
          include: ["reasoning.encrypted_content"],
        },
        t.timeoutMs,
      );
      if (r.status !== "completed") throw aiFailed("malformed");
      return r;
    },
  };
}
