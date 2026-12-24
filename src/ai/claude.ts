// The one place Claude is called and described: how 設定 names it, the client (key, address, retries), the model, the
// refusal fallback and the rules for how an answer ends (a timeout included). The adapters give it only their prompt,
// their output schema and, for the AI 指令, the tool loop (src/command/claude.ts).
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { BetaMessage, BetaMessageParam, BetaToolUnion } from "@anthropic-ai/sdk/resources/beta";
import type { Env } from "../env";
import { aiFailed, httpFailed, missingKey, modelIn, type Ask, type AskAi, type PrimaryAi } from "./ask";

/** Claude as 設定 offers it for the primary AI (分類, the AI 指令: ADR 0002, ADR 0008). */
export const CLAUDE: PrimaryAi = {
  label: "Claude (Anthropic)",
  name: "Claude",
  key: "ANTHROPIC_API_KEY",
  model: { variable: "AI_MODEL", default: "claude-opus-5-5" },
  ask: (env) => claude(env).ask,
};

/** One request of a tool loop: the conversation so far and the tools the model may call. */
export interface ClaudeTurn {
  system: string;
  tools: BetaToolUnion[];
  messages: BetaMessageParam[];
  effort: "low" | "medium";
  timeoutMs: number;
}

export interface Claude {
  /** One question with a structured answer (分類). */
  ask: AskAi;
  /** One request of a tool loop (AI 指令). A refusal, a cut-off answer or a timeout throws; anything else is the caller's. */
  turn: (t: ClaudeTurn) => Promise<BetaMessage>;
}

/** Claude for this environment. Without `ANTHROPIC_API_KEY` each call fails when it is made, before anything is sent. */
export function claude(env: Env): Claude {
  const client = () => {
    const apiKey = env[CLAUDE.key];
    if (!apiKey) throw missingKey(CLAUDE.key);
    return new Anthropic({ apiKey, baseURL: env.ANTHROPIC_BASE_URL || undefined, maxRetries: 1 });
  };
  const request = (system: string) => ({
    model: modelIn(env, CLAUDE),
    max_tokens: 16000,
    // On a policy refusal the API re-runs the same request on a fallback model
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default" as const,
    system: [{ type: "text" as const, text: system, cache_control: { type: "ephemeral" as const } }],
  });
  // A timeout (the SDK has tried twice when it reports one) and an HTTP error read as OpenAI's do (src/ai/ask.ts): the
  // SDK's own error quotes the API's whole message. Without a status the request never got an answer
  const sent = <T>(call: Promise<T>): Promise<T> =>
    call.catch((e: unknown) => {
      if (e instanceof Anthropic.APIConnectionTimeoutError) throw aiFailed("timeout");
      if (e instanceof Anthropic.APIError && typeof e.status === "number") throw httpFailed(CLAUDE, e.status, e.type, e.errorCode);
      throw e;
    });
  // Checked before the content is read: a cut-off answer is not malformed, it is too long
  const ended = (res: BetaMessage) => {
    if (res.stop_reason === "refusal") throw aiFailed("refusal");
    if (res.stop_reason === "max_tokens") throw aiFailed("truncated");
    return res;
  };

  return {
    ask: async <T>(q: Ask<T>) => {
      const format = betaZodOutputFormat(q.output);
      const res = ended(
        await sent(
          client().beta.messages.create(
            { ...request(q.system), messages: [{ role: "user", content: q.user }], output_config: { effort: q.effort, format: { type: format.type, schema: format.schema } } },
            { timeout: q.timeoutMs },
          ),
        ),
      );
      const text = res.content.find((b) => b.type === "text")?.text;
      try {
        if (text === undefined) throw new Error("no text");
        return { model: res.model, output: format.parse(text) };
      } catch {
        throw aiFailed("malformed");
      }
    },
    turn: async (t) =>
      ended(
        await sent(
          client().beta.messages.create(
            // The system prompt and the conversation so far are cached, so a follow-up question is not computed again
            { ...request(t.system), cache_control: { type: "ephemeral" }, tools: t.tools, messages: t.messages, output_config: { effort: t.effort } },
            { timeout: t.timeoutMs },
          ),
        ),
      ),
  };
}
