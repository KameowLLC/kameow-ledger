// What the AI 指令's two adapters share (command/claude.ts on Claude, command/openai.ts on OpenAI; ADR 0008), so an
// answer behaves the same whichever AI its conversation started with: the tool loop (`runToolLoop`: how many requests
// and tool calls an answer may take, what each request asks for, how the model's tool call is run, only the tools given
// with their input checked, and the errors the owner sees), how a message lays out its files and text, and how a kept
// file is read back just before it is sent. An adapter gives only its provider's format (`ToolLoopFormat`).
import { AiFailedError } from "../ai/ask";
import { LedgerError } from "../lib/errors";
import { fileKind } from "../lib/upload";
import type { StoredFile } from "./files";
import type { CommandTool } from "./tools";

/** How many requests one message may take (reading data, proposing). */
const MAX_ITERATIONS = 10;

/**
 * How many tool calls one message may make, over all its requests: a request can make any number at once, and each reads
 * the books or makes a 提案.
 */
const MAX_TOOL_CALLS = 50;

/** What a call past MAX_TOOL_CALLS is answered: it did not run, and the model can still answer with what it has read. */
const TOO_MANY_CALLS: ToolResult = { ok: false, error: `一則訊息最多用 ${MAX_TOOL_CALLS} 次工具，這次沒有執行；請用已經查到的資料回答` };

/** What every request of an answer asks for: how hard the model thinks, and how long it may take. */
const REQUEST = { effort: "medium", timeoutMs: 90_000 } as const;

/** What an answer says when the model ends without text. */
const NO_TEXT = "（AI 沒有回覆文字）";

/** The question is the owner's, so a cut-off answer says what they can do about it; elsewhere the wording is shared. */
const forTheOwner = (e: unknown): unknown => (e instanceof AiFailedError && e.why === "truncated" ? new LedgerError(`${e.message}，請把問題縮小`) : e);

/** A tool call as an answer makes it: the tool's name, and its input as the model gave it (read, and checked, when run). */
export interface ToolCall {
  name: string;
  input: () => unknown;
}

/** How a tool call ended: the tool's output, or the error the model reads. */
export type ToolResult = { ok: true; out: string } | { ok: false; error: string };

/**
 * A provider's format of the tool loop. `Item`: a kept item of the conversation, sent back unchanged on every request
 * (`command_turns.api_json` holds them); `Answer`: one response; `Call`: a tool call as the provider gives it.
 */
export interface ToolLoopFormat<Item, Answer, Call extends ToolCall> {
  /** One request with the conversation so far */
  ask(items: Item[], request: typeof REQUEST): Promise<Answer>;
  /** The items an answer adds to the conversation, as they came */
  items(answer: Answer): Item[];
  /** The tools it calls; none when it is the final answer */
  calls(answer: Answer): Call[];
  /** Its text, when it is the final answer */
  text(answer: Answer): string;
  model(answer: Answer): string;
  /** The items that give the model the results of its calls, in their order */
  results(done: { call: Call; result: ToolResult }[]): Item[];
}

/**
 * One answer: requests with the conversation so far (`history`, then `message` and what the answer added since),
 * running every tool call and sending its result back, until an answer calls no tool. Its text, or NO_TEXT, is the
 * answer; `messages` is everything it added, `message` first, for the next turn. An answer still calling tools after
 * MAX_ITERATIONS requests fails; a call past MAX_TOOL_CALLS is not run and the model is told so.
 */
export async function runToolLoop<Item, Answer, Call extends ToolCall>(
  format: ToolLoopFormat<Item, Answer, Call>,
  turn: { history: Item[]; message: Item; tools: CommandTool[] },
): Promise<{ model: string; answer: string; messages: Item[] }> {
  const added: Item[] = [turn.message];
  let called = 0;
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const answer = await format.ask([...turn.history, ...added], REQUEST).catch((e: unknown) => {
      throw forTheOwner(e);
    });
    added.push(...format.items(answer));
    const calls = format.calls(answer);
    if (!calls.length) return { model: format.model(answer), answer: format.text(answer).trim() || NO_TEXT, messages: added };
    const done: { call: Call; result: ToolResult }[] = [];
    for (const call of calls) done.push({ call, result: ++called > MAX_TOOL_CALLS ? TOO_MANY_CALLS : await callTool(turn.tools, call.name, call.input) });
    added.push(...format.results(done));
  }
  throw new Error(`AI 查了 ${MAX_ITERATIONS} 輪還沒查完，請把問題縮小`);
}

/** A file as a kept message holds it: its R2 key, replaced by its content just before each request. */
export interface FileRef {
  type: "command_file";
  key: string;
  media_type: string;
}

/**
 * A message's own parts, in order: for each file its number and name, then the file itself, and the text last. A file
 * the AI cannot read (a HEIC) is sent as its name only.
 */
export function messageParts(files: StoredFile[], text: string): ({ type: "text"; text: string } | FileRef)[] {
  const parts: ({ type: "text"; text: string } | FileRef)[] = [];
  for (const f of files) {
    parts.push({ type: "text", text: `檔案 ${f.index}：${f.name}` });
    if (fileKind(f.type).ai) parts.push({ type: "command_file", key: f.key, media_type: f.type });
  }
  parts.push({ type: "text", text });
  return parts;
}

/** A kept file as it is sent: a PDF, a picture (base64), or a line of text when it cannot be. */
export type FileContent = { as: "document"; data: string } | { as: "image"; type: string; data: string } | { as: "text"; text: string };

/**
 * Reads the kept files back for one answer, each from R2 once however many of its requests send it. A file deleted
 * since (its conversation expired) is said to be gone.
 */
export function fileReader(loadFile: (key: string) => Promise<string | null>): (ref: FileRef) => Promise<FileContent> {
  const loaded = new Map<string, Promise<string | null>>();
  return async (ref) => {
    if (!loaded.has(ref.key)) loaded.set(ref.key, loadFile(ref.key));
    const data = await loaded.get(ref.key);
    if (!data) return { as: "text", text: "（這個檔案已經過期刪除）" };
    const kind = fileKind(ref.media_type);
    if (kind.ai === "document") return { as: "document", data };
    if (kind.ai === "image") return { as: "image", type: kind.type, data };
    return { as: "text", text: `（${kind.label}，看不到內容）` };
  };
}

/**
 * Runs one tool call of the model: only a tool it was given, with its input checked against the tool's schema. A call
 * that fails (no such tool, an input that does not fit, an error while reading) is answered with the error, for the
 * model to read; it never ends the answer.
 */
async function callTool(tools: CommandTool[], name: string, input: () => unknown): Promise<ToolResult> {
  try {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`沒有 ${name} 這個工具`);
    return { ok: true, out: await tool.run(tool.input.parse(input())) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
