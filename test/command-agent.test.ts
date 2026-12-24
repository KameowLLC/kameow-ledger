// The AI 指令's tool loop (src/command/agent.ts), proven once with a made-up format: how many requests an answer may
// take, what every request asks for, an answer with no text, a cut-off answer, and how each tool call is run. Each
// adapter's own format (how it reads an answer and answers its calls) is tested in test/command.test.ts (Claude) and
// test/command-openai.test.ts (OpenAI).
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { aiFailed } from "../src/ai/ask";
import { runToolLoop, type ToolLoopFormat } from "../src/command/agent";
import type { CommandTool } from "../src/command/tools";

/** An item of the made-up format: what was said, by whom. */
type Item = { from: "owner" | "ai" | "tool"; text: string };
/** An answer of the made-up format: its text, and the tools it calls by name with their input. */
type Answer = { text: string; calls: { name: string; input: unknown }[] };

const ECHO = z.object({ say: z.string() });
const echo: CommandTool<typeof ECHO> = { name: "echo", step: "查交易", promptLine: "x", description: "x", input: ECHO, run: async ({ say }) => `echo:${say}` };

/** A format that answers with `answers` in turn and records each request. */
function fake(answers: (Answer | (() => Promise<Answer>))[]) {
  const asked: { items: Item[]; request: unknown }[] = [];
  const format: ToolLoopFormat<Item, Answer, { name: string; input: () => unknown }> = {
    ask: async (items, request) => {
      asked.push({ items, request });
      const a = answers.shift() ?? { text: "（沒了）", calls: [] };
      return typeof a === "function" ? a() : a;
    },
    items: (a) => [{ from: "ai", text: a.text }],
    calls: (a) => a.calls.map((c) => ({ name: c.name, input: () => c.input })),
    text: (a) => a.text,
    model: () => "fake-model",
    results: (done) => done.map(({ call, result }) => ({ from: "tool", text: `${call.name} ${result.ok ? result.out : `錯誤：${result.error}`}` })),
  };
  return { format, asked };
}

const owner: Item = { from: "owner", text: "問" };
const history: Item[] = [{ from: "owner", text: "之前" }, { from: "ai", text: "之前的答" }];

describe("the AI 指令's tool loop", () => {
  it("asks with the history and the message, runs each call, sends the results back, and keeps everything in order", async () => {
    const { format, asked } = fake([
      { text: "", calls: [{ name: "echo", input: { say: "a" } }, { name: "nothing", input: {} }, { name: "echo", input: { say: 1 } }] },
      { text: "  答案  ", calls: [] },
    ]);
    const r = await runToolLoop(format, { history, message: owner, tools: [echo as unknown as CommandTool] });
    expect(r).toEqual({
      model: "fake-model",
      answer: "答案",
      messages: [
        owner,
        { from: "ai", text: "" },
        // Only a tool it was given, with its input checked: the others are errors for the model to read
        { from: "tool", text: "echo echo:a" },
        { from: "tool", text: "nothing 錯誤：沒有 nothing 這個工具" },
        { from: "tool", text: expect.stringMatching(/^echo 錯誤：/) },
        { from: "ai", text: "  答案  " },
      ],
    });
    expect(asked.map((a) => a.items.length)).toEqual([3, 7]);
    expect(asked[1].items).toEqual([...history, ...r.messages.slice(0, 5)]);
    // Every request asks for the same effort and the same time limit
    expect(asked.map((a) => a.request)).toEqual([{ effort: "medium", timeoutMs: 90_000 }, { effort: "medium", timeoutMs: 90_000 }]);
  });

  it("an answer with no text is empty, for the page to say so", async () => {
    const { format } = fake([{ text: " \n ", calls: [] }]);
    expect((await runToolLoop(format, { history: [], message: owner, tools: [] })).answer).toBe("");
  });

  it("stops after 10 requests still calling tools", async () => {
    const { format, asked } = fake(Array.from({ length: 12 }, () => ({ text: "", calls: [{ name: "echo", input: { say: "x" } }] })));
    await expect(runToolLoop(format, { history: [], message: owner, tools: [echo as unknown as CommandTool] })).rejects.toThrow(/^AI 查了 10 輪還沒查完，請把問題縮小$/);
    expect(asked).toHaveLength(10);
  });

  it("runs at most 50 tool calls, over all the requests of an answer; a call past that is an error the model reads, and it still answers", async () => {
    let ran = 0;
    const counted = { ...echo, run: async ({ say }: { say: string }) => (ran++, `echo:${say}`) } as unknown as CommandTool;
    const round = (n: number): Answer => ({ text: "", calls: Array.from({ length: n }, () => ({ name: "echo", input: { say: "x" } })) });
    const { format, asked } = fake([round(30), round(30), { text: "查到這裡", calls: [] }]);
    const r = await runToolLoop(format, { history: [], message: owner, tools: [counted] });
    expect(ran).toBe(50);
    expect(r.answer).toBe("查到這裡");
    // Every call has its result, in order: 20 of the second round's 30 ran
    const results = asked[2].items.filter((x) => x.from === "tool").map((x) => x.text);
    expect(results).toHaveLength(60);
    expect(results.slice(0, 50).every((x) => x === "echo echo:x")).toBe(true);
    expect(new Set(results.slice(50))).toEqual(new Set(["echo 錯誤：一則訊息最多用 50 次工具，這次沒有執行；請用已經查到的資料回答"]));
  });

  it("a cut-off answer tells the owner what to do; other failures pass through as they are", async () => {
    const cut = fake([async () => { throw aiFailed("truncated"); }]);
    await expect(runToolLoop(cut.format, { history: [], message: owner, tools: [] })).rejects.toThrow(/，請把問題縮小$/);
    const refused = fake([async () => { throw aiFailed("refusal"); }]);
    await expect(runToolLoop(refused.format, { history: [], message: owner, tools: [] })).rejects.toThrow(/^AI 拒絕回答這個請求$/);
  });
});
