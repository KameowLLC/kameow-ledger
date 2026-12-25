// The AI the system uses, built in one place: the routes (the app.tsx middleware), the jobs (jobs.ts) and the AI 指令
// Workflow (command/workflow.ts) all read `aiPorts`. Tests replace the whole set with fakes (`fakeAi` in test/helpers.ts).
// It also answers what 設定 shows about the AI: the providers it offers (listed in src/ai/providers.ts) and the key
// that is missing (`aiReadiness`).
import { modelIn, type AskAi, type PrimaryAi } from "./ai/ask";
import { CLAUDE, claude } from "./ai/claude";
import { aiClassifier } from "./ai/classifier";
import { openai } from "./ai/openai";
import { AI_PROVIDERS, PRIMARY_AIS, type AiProvider } from "./ai/providers";
import type { AiClassifier } from "./classify/engine";
import { claudeCommandAgent } from "./command/claude";
import { openAiCommandAgent } from "./command/openai";
import type { CommandAgent } from "./command/run";
import type { Env } from "./env";
import { msg } from "./i18n";
import { LedgerError } from "./lib/errors";
import { getSettings } from "./settings";
import { usesSandbox } from "./sync/mercury-source";

export interface AiPorts {
  /** 分類 (the daily sync, 立刻同步, 請 AI 重新分類) */
  classifier: AiClassifier;
  /** AI 指令's tool loop, run in its Workflow: each turn on the AI its conversation started with (偵測續約 included) */
  commandAgent: CommandAgent;
}

const isProvider = (name: string): name is AiProvider => Object.hasOwn(PRIMARY_AIS, name);

/** The provider a setting names. A value 設定 never writes is read as the default, Claude. */
const primaryAi = (name: string): PrimaryAi => (isProvider(name) ? PRIMARY_AIS[name] : CLAUDE);

/** The AI 指令's tool loop on each provider: a provider 設定 offers needs one (ADR 0008). */
const COMMAND_AGENTS = {
  claude: (env) => claudeCommandAgent(claude(env)),
  openai: (env) => openAiCommandAgent(openai(env)),
} satisfies Record<AiProvider, (env: Env) => CommandAgent>;

/**
 * The AI 指令's answer on the AI the turn's conversation started with, whatever 設定 says now (ADR 0008). Without that
 * AI's key the turn fails before anything is sent, saying which AI the conversation keeps; a conversation is never moved
 * to the other AI, and one naming an AI no longer offered fails too.
 */
const commandAgent =
  (env: Env): CommandAgent =>
  async (t) => {
    if (!isProvider(t.provider)) throw new LedgerError(msg("這個對話用的 AI（{name}）已經不能用了，請開新對話", { name: t.provider }));
    const ai = PRIMARY_AIS[t.provider];
    if (!env[ai.key]) throw new LedgerError(msg("沒有設定 {key}：這個對話用 {name}，對話開始後不會換 AI；要換就到設定頁選另一家 AI，再開新對話", { key: ai.key, name: ai.name }));
    return COMMAND_AGENTS[t.provider](env)(t);
  };

/**
 * 分類 goes to the primary AI that 設定 names, read each time it is called; the AI 指令 (偵測續約 included) to the
 * one its conversation started with, which was the primary AI then (ADR 0002, ADR 0008). A provider without its key
 * fails when called; nothing falls back to the other.
 */
export function aiPorts(env: Env): AiPorts {
  const primary: AskAi = async (q) => primaryAi((await getSettings(env.DB)).ai_provider).ask(env)(q);
  return {
    // The Mercury sandbox's GL codes are made up, so the classifier weighs them less there
    classifier: aiClassifier(primary, !usesSandbox(env)),
    commandAgent: commandAgent(env),
  };
}

/** What 設定 shows about the AI in this environment. */
export interface AiReadiness {
  /** The providers 設定 offers, in its order, each with the model it uses here and the variable that names it */
  providers: { id: AiProvider; label: string; name: string; model: string; modelVar: string }[];
  /** The key the primary AI needs, when it is not set: 分類, 偵測續約 and the AI 指令 fail until it is */
  primaryKeyMissing: string | null;
}

/** Which providers 設定 offers, and the key that is missing for the primary AI it names. */
export function aiReadiness(env: Env, provider: AiProvider): AiReadiness {
  const primary = primaryAi(provider);
  return {
    providers: AI_PROVIDERS.map((id) => {
      const p = PRIMARY_AIS[id];
      return { id, label: p.label, name: p.name, model: modelIn(env, p), modelVar: p.model.variable };
    }),
    primaryKeyMissing: env[primary.key] ? null : primary.key,
  };
}
