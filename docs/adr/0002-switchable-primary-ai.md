# 2. A switchable primary AI

Date: 2026-12-09 · Status: accepted; "The AI 指令 stays Claude-only" superseded by [ADR 0008](0008-command-follows-primary-ai.md)

## Context

The original spec asked for switching between AI providers (多家 AI 切換), and it was not done.
Every AI call went to Anthropic's Claude; `AI_MODEL` could choose another Claude model but not another provider. The
spec left the requirement open: a fallback when Claude is down, or a way to compare providers' classifications.

The system asks an AI three things: 分類 (a batch of 交易 → 會計科目), 偵測續約 (rare payees → renewals), and the AI 指令
(a conversation with read-only tools, files and proposals). The first two are a prompt plus an output schema
behind a provider-neutral question (`AskAi`, `src/ai/ask.ts`); the AI 指令 is a Claude tool loop that keeps Claude's
messages, thinking blocks included, and sends them back unchanged on the next turn.

## Decision

The owner decided:

- **One primary AI** answers 分類 and 偵測續約. It is chosen on the 設定 page and stored as the setting `ai_provider`
  (`claude` or `openai`), with an 操作紀錄 entry like every other setting. The default is Claude.
- **The second provider is OpenAI.** `src/ai/openai.ts` answers the same `AskAi` questions as `src/ai/claude.ts`:
  the same system prompt, the same user message, the same output schema (as a strict JSON schema on the Responses
  API), and the same three errors for a refusal, a cut-off answer and an answer that does not fit the schema.
- ~~**The AI 指令 stays Claude-only.** Its tool loop, its stored conversation and its file handling are Claude's format;
  a second implementation would double the most security-sensitive code for little gain.~~ Superseded on 2026-12-11 by
  [ADR 0008](0008-command-follows-primary-ai.md): the AI 指令 follows the primary AI, and a conversation keeps the AI it
  started with.
- **No silent fallback.** If the chosen provider has no API key, its calls fail like a missing Anthropic key does: the
  分類 job raises an `ai_failed` 警示 and the 交易 wait in 待確認, 偵測續約 shows the error, and the 設定 page says so.
  Nothing is sent to the other provider instead, because the owner decided where the data goes.
- The setting is read each time 分類 or 偵測續約 runs, so a change applies to the next call without a deploy.

OpenAI is called with plain `fetch` rather than the `openai` package: one endpoint, a dozen lines, no new dependency
in `npm audit`, and the same global `fetch` the tests already replace. The model is the `OPENAI_MODEL` variable in
`wrangler.jsonc`, as `AI_MODEL` is for Claude. The owner chose `gpt-6.2-sol` as the default: OpenAI's everyday model,
cheaper than the flagship `gpt-6.2-astra`, for batches of 20 routine classifications.

The AI 指令's `system_status` tool reports the choice (`primary_ai`: `claude` or `openai`), so the AI can tell the owner
who classifies.

## Consequences

- When OpenAI is chosen, the 分類 and 偵測續約 payloads that `docs/usage.md` lists go to OpenAI instead of Anthropic;
  when Claude is chosen, nothing goes to OpenAI. The guide says so, and requests set `store: false`.
- Claude's server-side refusal fallback has no OpenAI counterpart: an OpenAI refusal is an error.
- The 設定 page shows which key is missing. (The AI 指令 needed `ANTHROPIC_API_KEY` whatever the choice until
  [ADR 0008](0008-command-follows-primary-ai.md).)
- A third provider is one more module answering `AskAi` and one more value of `ai_provider`.
- Comparing providers side by side was not built; the choice is one provider at a time.
