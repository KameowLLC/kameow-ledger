// The AI 指令's Claude adapter: Claude's format of the tool loop that command/agent.ts runs. Every message sent and
// received in a turn is kept and sent back unchanged on the next turn (thinking blocks included, which must not be altered). A file is stored in the
// kept messages as its R2 key only ({ type: "command_file" }) and replaced by its content just before it is sent.
// What it shares with the OpenAI adapter (the loop, files, tool calls, errors) is command/agent.ts; how Claude is called (client,
// model, fallback, how an answer ends) is src/ai/claude.ts.
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { BetaContentBlockParam, BetaMessage, BetaMessageParam, BetaToolResultBlockParam } from "@anthropic-ai/sdk/resources/beta";
import type { Claude } from "../ai/claude";
import { fileReader, messageParts, runToolLoop, type FileRef, type ToolCall } from "./agent";
import type { CommandAgent } from "./run";

type Stored = { role: "user" | "assistant"; content: (BetaContentBlockParam | FileRef)[] };

export function claudeCommandAgent(claude: Claude): CommandAgent {
  return async ({ system, history, text, files, tools, loadFile }) => {
    const defs = tools.map((t) => {
      const { run: _run, parse: _parse, close: _close, ...def } = betaZodTool({ name: t.name, description: t.description, inputSchema: t.input, run: t.run });
      return def;
    });

    const read = fileReader(loadFile);
    const hydrate = async (block: BetaContentBlockParam | FileRef): Promise<BetaContentBlockParam> => {
      if (block.type !== "command_file") return block;
      const c = await read(block);
      if (c.as === "document") return { type: "document", source: { type: "base64", media_type: "application/pdf", data: c.data } };
      if (c.as === "image") return { type: "image", source: { type: "base64", media_type: c.type as "image/jpeg" | "image/png" | "image/webp", data: c.data } };
      return { type: "text", text: c.text };
    };
    const toApi = async (msgs: Stored[]): Promise<BetaMessageParam[]> =>
      Promise.all(msgs.map(async (m) => ({ role: m.role, content: await Promise.all(m.content.map(hydrate)) })));

    type Call = ToolCall & { id: string };
    return runToolLoop<Stored, BetaMessage, Call>(
      {
        ask: async (items, request) => claude.turn({ system, tools: defs, messages: await toApi(items), ...request }),
        items: (res) => [{ role: "assistant", content: res.content as BetaContentBlockParam[] }],
        // A final answer is one that stopped for another reason than a tool call
        calls: (res) => (res.stop_reason === "tool_use" ? res.content.flatMap((b) => (b.type === "tool_use" ? [{ id: b.id, name: b.name, input: () => b.input }] : [])) : []),
        text: (res) => res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n"),
        model: (res) => res.model,
        // All the results in one user message; a failed call is marked as an error
        results: (done) => [{
          role: "user",
          content: done.map(({ call, result: r }): BetaToolResultBlockParam =>
            r.ok ? { type: "tool_result", tool_use_id: call.id, content: r.out } : { type: "tool_result", tool_use_id: call.id, is_error: true, content: r.error }),
        }],
      },
      { history: history as Stored[], message: { role: "user", content: messageParts(files, text) }, tools },
    );
  };
}
