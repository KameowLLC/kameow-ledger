// The AI 指令's OpenAI adapter (ADR 0008), the counterpart of command/claude.ts on OpenAI's Responses API: its format
// of the tool loop that command/agent.ts runs (function calling). Nothing is kept at OpenAI (`store: false`), so every request sends the whole
// conversation: every item sent and received is kept, in order, and sent back unchanged on the next request and the
// next turn, reasoning items included (their content comes encrypted, and only that copy lets the model go on from
// its reasoning). A file is kept as its R2 key only ({ type: "command_file" }) and replaced by its content just before
// it is sent. What it shares with the Claude adapter (the loop, files, tool calls, errors) is command/agent.ts; how OpenAI is
// called (key, model, retries, how an answer ends) is src/ai/openai.ts.
import { z } from "zod";
import { openAiSchema, type OpenAi, type OpenAiFunction, type OpenAiOutput, type OpenAiResponse } from "../ai/openai";
import { fileReader, messageParts, runToolLoop, type FileRef, type ToolCall } from "./agent";
import type { CommandAgent } from "./run";

/** A part of the owner's message as it is kept: text, or a file by its key. */
type Part = { type: "input_text"; text: string } | FileRef;
type Message = { role: "user"; content: Part[] };

/** A kept item, as JSON: the owner's message (its files by key), an item of OpenAI's answer, or a function's output. */
type Item = Message | OpenAiOutput | { type: "function_call_output"; call_id?: string; output: string };

const isMessage = (item: Item): item is Message => "role" in item && item.role === "user" && Array.isArray(item.content);

export function openAiCommandAgent(openai: OpenAi): CommandAgent {
  return async ({ system, history, text, files, tools, loadFile }) => {
    // Not strict: strict mode would make every optional input required, and each tool checks its own input anyway
    const defs: OpenAiFunction[] = tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: openAiSchema(z.toJSONSchema(t.input)), strict: false }));

    const read = fileReader(loadFile);
    const hydrate = async (part: Part) => {
      if (part.type !== "command_file") return part;
      const c = await read(part);
      // The file name is the stored one (its id), whose extension always matches the content
      if (c.as === "document") return { type: "input_file", filename: part.key.slice(part.key.lastIndexOf("/") + 1), file_data: `data:application/pdf;base64,${c.data}` };
      if (c.as === "image") return { type: "input_image", image_url: `data:${c.type};base64,${c.data}` };
      return { type: "input_text", text: c.text };
    };
    const toApi = (items: Item[]) => Promise.all(items.map(async (item) => (isMessage(item) ? { ...item, content: await Promise.all(item.content.map(hydrate)) } : item)));

    type Call = ToolCall & { call_id?: string };
    return runToolLoop<Item, OpenAiResponse, Call>(
      {
        ask: async (items, request) => openai.turn({ system, tools: defs, input: await toApi(items), ...request }),
        items: (res) => res.output,
        calls: (res) => res.output.flatMap((o) => (o.type === "function_call" ? [{ call_id: o.call_id, name: o.name ?? "", input: () => JSON.parse(o.arguments ?? "") as unknown }] : [])),
        text: (res) =>
          res.output
            .flatMap((o) => (o.type === "message" ? (o.content ?? []) : []))
            .flatMap((c) => (c.type === "output_text" && c.text ? [c.text] : []))
            .join("\n"),
        model: (res) => res.model,
        // One output per call; there is no error flag on a function's output: an error is said in it, as the tools say theirs
        results: (done) => done.map(({ call, result: r }) => ({ type: "function_call_output" as const, call_id: call.call_id, output: r.ok ? r.out : JSON.stringify({ error: r.error }) })),
      },
      {
        history: history as Item[],
        message: { role: "user", content: messageParts(files, text).map((p): Part => (p.type === "text" ? { type: "input_text", text: p.text } : p)) },
        tools,
      },
    );
  };
}
