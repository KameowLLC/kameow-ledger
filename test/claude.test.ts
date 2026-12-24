// The Claude call module (src/ai/claude.ts) behind the two adapters, and the one set of AI ports (src/ai.ts) that the
// routes, the jobs and the Workflows read. No test reaches Claude: `fetch` is a fake that records each request.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aiPorts, type AiPorts } from "../src/ai";
import type { ClassifierItem } from "../src/ai-view";
import { commandTools } from "../src/command/tools";
import { runSync } from "../src/jobs";
import { upsertSourceTxn } from "../src/ledger/write";
import { getCategories } from "../src/categories";
import { aiKeys, envWith } from "./env";
import { count, db, fakeAi, freshDb, src } from "./helpers";

beforeEach(freshDb);
afterEach(() => vi.unstubAllGlobals());

const KEYED = envWith(aiKeys);
const item: ClassifierItem = { id: "T1", date: "2026-03-10", amount_usd: 49, direction: "out", account: "Checking", account_type: "公司銀行存款帳戶", payee: "Example SaaS", description: "EXAMPLE.COM", confirmed_history: [] };

/** A Messages API answer. */
const message = (content: unknown[], stop_reason: string, model = "claude-opus-5-5") =>
  Response.json({ id: "msg", type: "message", role: "assistant", model, content, stop_reason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
const json = (v: unknown) => [{ type: "text", text: JSON.stringify(v) }];

/** Replaces `fetch` with one that answers every request with `answer()` and records what was sent. */
function fakeClaude(answer: () => Response) {
  const sent: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(init.body as string), headers: new Headers(init.headers) });
    return answer();
  });
  return sent;
}

/** Calls each of the two adapters once with a small input (偵測續約 is part of the AI 指令). */
async function callAll(ports: AiPorts) {
  const cats = await getCategories(db(), true);
  const { tools } = commandTools(db(), { today: "2026-03-20" });
  return [
    () => ports.classifier([item], cats),
    () => ports.commandAgent({ provider: "claude", system: "SYS", history: [], text: "有幾個帳戶", files: [], tools, loadFile: async () => null }),
  ];
}

describe("one Claude call module behind the two adapters", () => {
  it("every adapter sends the default model, the refusal fallback and a cached system prompt", async () => {
    const sent = fakeClaude(() => message(json({ results: [] }), "end_turn"));
    for (const call of await callAll(aiPorts(KEYED))) await call();
    expect(sent).toHaveLength(2);
    for (const { url, body, headers } of sent) {
      expect(url).toBe("https://api.anthropic.com/v1/messages");
      expect(body).toMatchObject({ model: "claude-opus-5-5", max_tokens: 16000, fallbacks: "default", system: [{ type: "text", cache_control: { type: "ephemeral" } }] });
      expect(headers.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
    }
    const [classify, command] = sent.map((s) => s.body);
    // 分類: one user message, a JSON schema for the answer
    expect(classify.output_config).toMatchObject({ effort: "low", format: { type: "json_schema" } });
    expect(JSON.stringify(classify.messages)).toContain('"id\\":\\"T1\\"');
    // AI 指令: the tools and the whole conversation are cached too
    expect(command).toMatchObject({ cache_control: { type: "ephemeral" }, output_config: { effort: "medium" }, system: [{ text: "SYS" }] });
    expect((command.tools as unknown[]).length).toBeGreaterThan(0);
  });

  it("AI_MODEL and ANTHROPIC_BASE_URL change every adapter at once", async () => {
    const sent = fakeClaude(() => message(json({ results: [] }), "end_turn", "claude-sonnet-5-5"));
    const ports = aiPorts(envWith(aiKeys, { AI_MODEL: "claude-sonnet-5-5", ANTHROPIC_BASE_URL: "https://gateway.example.com/anthropic" }));
    for (const call of await callAll(ports)) await call();
    expect(sent.map((s) => s.body.model)).toEqual(["claude-sonnet-5-5", "claude-sonnet-5-5"]);
    expect(sent.every((s) => s.url.startsWith("https://gateway.example.com/anthropic/v1/messages"))).toBe(true);
  });

  it("the model that answered is what the adapters report", async () => {
    fakeClaude(() => message(json({ results: [{ id: "T1", category_code: "6200", confidence: 0.8, reason: "軟體訂閱" }] }), "end_turn", "claude-opus-5"));
    const cats = await getCategories(db(), true);
    expect(await aiPorts(KEYED).classifier([item], cats)).toEqual({ model: "claude-opus-5", results: [{ id: "T1", category_code: "6200", confidence: 0.8, reason: "軟體訂閱" }] });
  });

  it("a refusal, a cut-off answer and an answer that does not fit the schema are the same error in every adapter", async () => {
    fakeClaude(() => message([], "refusal"));
    for (const call of await callAll(aiPorts(KEYED))) await expect(call()).rejects.toThrow(/^AI 拒絕回答這個請求$/);
    // A cut-off answer: the AI 指令 alone adds what the owner can do about it, since the question is theirs
    fakeClaude(() => message([{ type: "text", text: '{"results":[' }], "max_tokens"));
    const [classifyCut, commandCut] = await callAll(aiPorts(KEYED));
    await expect(classifyCut()).rejects.toThrow(/^AI 的回答太長被截斷了$/);
    await expect(commandCut()).rejects.toThrow(/^AI 的回答太長被截斷了，請把問題縮小$/);
    // Only the adapter with an output schema can get an answer that does not fit it
    fakeClaude(() => message(json({ results: [{ id: "T1" }] }), "end_turn"));
    const [classify] = await callAll(aiPorts(KEYED));
    await expect(classify()).rejects.toThrow(/^AI 回傳的內容不完整$/);
  });

  it("a request that times out is tried once more, then reads the same in every adapter", async () => {
    const sent = fakeClaude(() => {
      throw new DOMException("The operation was aborted", "AbortError");
    });
    for (const call of await callAll(aiPorts(KEYED))) await expect(call()).rejects.toThrow(/^AI 太久沒有回應$/);
    expect(sent).toHaveLength(4);
  });

  it("an HTTP error names its status and the API's codes, never its message, in every adapter", async () => {
    const cases: [number, unknown, RegExp][] = [
      [401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key: test-anth***" } }, /^Claude 回應 HTTP 401（authentication_error）$/],
      // A code of its own says more than the kind: which limit was reached
      [400, { type: "error", error: { type: "billing_error", message: "Example words", details: { error_code: "enforced_spend_limit_reached" } } }, /^Claude 回應 HTTP 400（billing_error、enforced_spend_limit_reached）$/],
      // A gateway's own page, and a kind that is not a code: the status alone
      [400, "<html>Example words</html>", /^Claude 回應 HTTP 400$/],
      [400, { error: { type: "Example words, not a code", message: "Example words" } }, /^Claude 回應 HTTP 400$/],
      [400, { error: { type: { a: 1 }, message: "Example words" } }, /^Claude 回應 HTTP 400$/],
    ];
    for (const [status, body, want] of cases) {
      const sent = fakeClaude(() => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
      const [classify, command] = await callAll(aiPorts(KEYED));
      await expect(classify()).rejects.toThrow(want);
      await expect(command()).rejects.toThrow(want);
      expect(sent).toHaveLength(2);
    }
  });

  it("without ANTHROPIC_API_KEY every adapter fails before anything is sent", async () => {
    const sent = fakeClaude(() => message([], "end_turn"));
    for (const call of await callAll(aiPorts(envWith(aiKeys, { ANTHROPIC_API_KEY: undefined })))) await expect(call()).rejects.toThrow("沒有設定 ANTHROPIC_API_KEY");
    expect(sent).toHaveLength(0);
  });
});

describe("one set of AI ports for routes, jobs and Workflows", () => {
  it("the jobs take the same fake as the routes", async () => {
    const t = await upsertSourceTxn(db(), src({ payee_raw: "Example SaaS" }));
    const ai = fakeAi({ classifier: async (items) => ({ model: "fake", results: items.map((i) => ({ id: i.id, category_code: "6200", confidence: 0.5, reason: "r" })) }) });
    const r = await runSync(env, { fetch: (async () => Response.json({ accounts: [] })) as typeof fetch, ai });
    expect(r.ai.stats).toMatchObject({ classified: 1 });
    expect(await count("transactions WHERE id = ? AND classified_by = 'ai:fake'", t.id)).toBe(1);
  });

  it("a port the test did not prepare fails instead of reaching Claude", async () => {
    const sent = fakeClaude(() => message([], "end_turn"));
    const ai = fakeAi();
    for (const call of await callAll(ai)) await expect(call()).rejects.toThrow("這個測試沒有準備假的 AI");
    expect(sent).toHaveLength(0);
  });
});
