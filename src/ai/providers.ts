// The providers 設定 offers as the primary AI. The settings module checks `ai_provider` against this list, and
// src/ai.ts picks the one the setting names. The list is a module of its own because src/ai.ts reads the settings and
// imports everything the AI is built from, some of which read the settings too: the settings
// module importing src/ai.ts would close a loop of imports in which a module can load before a constant it reads.
import type { PrimaryAi } from "./ask";
import { CLAUDE } from "./claude";
import { OPENAI } from "./openai";

/**
 * The providers 設定 offers as the primary AI, in the order it lists them; the setting `ai_provider` is one of these
 * names. A third provider is one more module describing itself (src/ai/*.ts) and one more entry here (ADR 0002).
 */
export const PRIMARY_AIS = { claude: CLAUDE, openai: OPENAI } satisfies Record<string, PrimaryAi>;

export type AiProvider = keyof typeof PRIMARY_AIS;
export const AI_PROVIDERS = Object.keys(PRIMARY_AIS) as [AiProvider, ...AiProvider[]];
