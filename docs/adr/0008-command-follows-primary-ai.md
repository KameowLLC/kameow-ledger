# 8. The AI 指令 follows the primary AI

Date: 2026-12-11 · Status: accepted. Supersedes [ADR 0002](0002-switchable-primary-ai.md)'s "The AI 指令 stays Claude-only"

## Context

ADR 0002 made the primary AI switchable between Claude and OpenAI for 分類 and 偵測續約, and kept the AI 指令 on Claude
whatever the setting: its tool loop, its stored conversation and its file handling were Claude's format, and a second
implementation would double the most security-sensitive code for little gain.

On 2026-12-11 the owner asked for the AI 指令 to do what each page does, 偵測續約 included, which moves into the
AI 指令. Left as it was, 偵測續約 would go to Claude even with OpenAI chosen, and the AI 指令 would be the one AI
use the setting does not decide. The owner decided that every AI operation follows the primary AI chosen on the 設定
page, the AI 指令 included.

## Decision

- **The AI 指令 has an OpenAI implementation next to Claude's.** `src/command/openai.ts` runs the same tool loop on
  OpenAI's Responses API (function calling, at most 10 requests a message) with the same tools, the same system prompt
  and the same 提案. What the two adapters share (how a message lays out its files, how a kept file is read back, how a
  tool call is run, the errors) is one module, `src/command/agent.ts`, so the second implementation does not double the
  sensitive parts: the tools stay read-only and provider-neutral (`src/command/tools.ts`), a 提案 is still written only
  when the owner confirms it (`src/command/proposals.ts`), and a tool call can only run a tool it was given, with its
  input checked.
- **Nothing is stored at OpenAI.** Every request sets `store: false` (as ADR 0002 does for 分類 and 偵測續約), so every
  request sends the whole conversation. Each item sent and received is kept in `command_turns.api_json` and sent back
  unchanged and in order: the owner's message, OpenAI's reasoning items (their content comes encrypted; the request
  asks for `reasoning.encrypted_content`), its function calls and messages, and each function's output. A file is kept
  as its R2 key and replaced by its content just before each request, a PDF as a file input, a picture as an image
  input, a HEIC by its name only, exactly as the Claude adapter does. Files are sent inline (base64), not uploaded to
  OpenAI's Files API, so nothing stays there.
- **A conversation keeps the AI it started with.** `command_conversations.provider` records the primary AI when the
  conversation started (existing conversations are Claude's), and every turn of it, a retry included, goes to that AI.
  Changing the setting affects new conversations only; nothing is converted, because each provider's stored items
  (Claude's thinking blocks, OpenAI's encrypted reasoning) can be sent back only to the provider that made them.
- **No silent fallback.** If the conversation's AI has no key, the turn fails before anything is sent, saying which AI
  the conversation keeps and that a new conversation takes the setting. A conversation naming an AI no longer offered
  fails the same way. Nothing goes to the other provider.
- **The 設定 page** names the AI 指令 with 分類 and 偵測續約, and its missing-key warning says the AI 指令 fails too.
  There is no second key to warn about. The AI 指令's `system_status` tool reports `primary_ai` as the AI of new
  conversations.
- **A timeout reads the same on both providers** ("AI 太久沒有回應", `src/ai/ask.ts`), like a refusal and a cut-off answer
  already did; before, Claude's read as the SDK's English message.

The OpenAI documentation followed: Function calling (`developers.openai.com/api/docs/guides/function-calling`),
Reasoning, its stateless mode with encrypted reasoning items (`.../guides/reasoning`), Conversation state
(`.../guides/conversation-state`), File inputs (`.../guides/pdf-files`), Images and vision (`.../guides/images-vision`),
and the Responses API reference (`developers.openai.com/api/reference/resources/responses/methods/create`).

## Consequences

- When OpenAI is chosen, a new AI 指令 conversation goes to OpenAI: the system prompt, each message and its files, the
  tool results and the earlier turns, the same data `docs/usage.md` lists for the AI 指令 (hard rule 9). When Claude
  is chosen, it goes to Anthropic. A conversation started before the change keeps going where it started.
- Two tool loops exist. A change to how the AI 指令 talks to a provider (a new kind of content, a new error) is made in
  both adapters, or in `src/command/agent.ts` when it is shared; `test/command-openai.test.ts` holds the OpenAI side
  to the same behaviour as the Claude tests in `test/command.test.ts`.
  *Note (2026-12-18):* there is now one tool loop, `runToolLoop` in `src/command/agent.ts`: the round limit,
  the effort and time limit of every request, how a tool call is run and the errors are decided there once and tested
  once (`test/command-agent.test.ts`). An adapter gives only its provider's format (`ToolLoopFormat`: how a request
  is made, how the text and the tool calls are found in an answer, how the results are sent back). A change to a
  provider's format is made in its adapter; a change to the loop, in `agent.ts`. What `command_turns.api_json` keeps
  for each provider did not change.
- OpenAI has no counterpart to Claude's refusal fallback and its prompt caching is automatic; the AI 指令 on OpenAI
  behaves otherwise the same, and a refusal is an error there.
- A third provider needs a command adapter too: `src/ai.ts` lists one per provider 設定 offers, and the type checker
  refuses a provider without one.
- 偵測續約 is now part of the AI 指令 (a read tool and a 新增提醒事項 提案), so it follows the conversation's AI
  like everything else there; its own adapter (`src/ai/renewals.ts`, the `ReminderDetector` port) is gone, and 分類 is the
  one use that reads the setting on every call.
