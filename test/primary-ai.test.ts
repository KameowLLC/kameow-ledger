// The primary AI (設定): Claude or OpenAI answers 分類 and each new AI 指令 conversation, 偵測續約 included (ADR 0002,
// ADR 0008; the AI 指令 itself is test/command-openai.test.ts). No test reaches either provider: `fetch` is a fake that records
// each request and answers as the provider would.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { aiPorts, aiReadiness } from "../src/ai";
import { openAlerts } from "../src/alerts";
import type { Env } from "../src/env";
import type { ClassifierItem } from "../src/ai-view";
import { openAiSchema } from "../src/ai/openai";
import { commandTools } from "../src/command/tools";
import { runSync } from "../src/jobs";
import { auditHistory, changeLines } from "../src/lib/audit";
import { getCategories } from "../src/categories";
import { getSettings } from "../src/settings";
import { upsertSourceTxn } from "../src/ledger/write";
import { aiKeys, envWith } from "./env";
import { count, db, freshDb, html, one, post, setSetting, src, urlOf } from "./helpers";

beforeEach(freshDb);
afterEach(() => vi.unstubAllGlobals());

const KEYS = envWith(aiKeys);
const item: ClassifierItem = { id: "T1", date: "2026-03-10", amount_usd: 49, direction: "out", account: "Checking", account_type: "公司銀行存款帳戶", payee: "Example SaaS", description: "EXAMPLE.COM", confirmed_history: [] };
/** 分類, as each test below calls it: one 交易 */
const classify = async (E: Env) => aiPorts(E).classifier([item], await getCategories(db(), true));

/** A Responses API answer with one message. */
const response = (content: unknown[], over: Record<string, unknown> = {}) =>
  Response.json({ id: "resp_1", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "reasoning", id: "rs_1", summary: [] }, { type: "message", id: "msg_1", role: "assistant", status: "completed", content }], ...over });
const answer = (v: unknown) => response([{ type: "output_text", text: JSON.stringify(v), annotations: [] }]);
/** A Messages API answer. */
const message = (content: unknown[], stop_reason = "end_turn") =>
  Response.json({ id: "msg", type: "message", role: "assistant", model: "claude-opus-5-5", content, stop_reason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });

/** Replaces `fetch`: OpenAI and Anthropic get their own answers; every request is recorded. */
function fakeProviders(answers: { openai?: () => Response | Promise<Response>; anthropic?: () => Response }) {
  const sent: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit) => {
    const url = urlOf(input);
    sent.push({ url, body: JSON.parse(init.body as string), headers: new Headers(init.headers) });
    if (url.startsWith("https://api.openai.com/")) return (answers.openai ?? (() => answer({ results: [] })))();
    return (answers.anthropic ?? (() => message([{ type: "text", text: JSON.stringify({ results: [] }) }])))();
  });
  return sent;
}

describe("the OpenAI adapter", () => {
  beforeEach(() => setSetting(db(), "ai_provider", "openai"));

  it("分類: one Responses API request with the same prompt and a strict JSON schema; the answer is parsed", async () => {
    const sent = fakeProviders({ openai: () => answer({ results: [{ id: "T1", category_code: "6200", confidence: 0.8, reason: "軟體訂閱" }] }) });
    const cats = await getCategories(db(), true);
    expect(await aiPorts(KEYS).classifier([item], cats)).toEqual({ model: "gpt-6.2-sol", results: [{ id: "T1", category_code: "6200", confidence: 0.8, reason: "軟體訂閱" }] });
    expect(sent).toHaveLength(1);
    const [{ url, body, headers }] = sent;
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(headers.get("authorization")).toBe("Bearer test-openai");
    expect(body).toMatchObject({ model: "gpt-6.2-sol", reasoning: { effort: "low" }, store: false, max_output_tokens: 16000 });
    expect(body.instructions).toContain("分類表（代碼｜名稱｜類型｜說明）");
    expect(body.input).toContain('"id":"T1"');
    const format = (body.text as { format: { type: string; strict: boolean; schema: Record<string, unknown> } }).format;
    expect(format).toMatchObject({ type: "json_schema", strict: true, schema: { type: "object", required: ["results"], additionalProperties: false } });
    expect(JSON.stringify(format.schema)).toContain(`"category_code":{"type":"string","enum":${JSON.stringify(cats.map((c) => c.code))}}`);
    expect(format.schema).not.toHaveProperty("$schema");
  });

  it("a literal becomes an enum, since OpenAI's strict mode has no const; no AI 指令 tool sends one", () => {
    expect(openAiSchema(z.toJSONSchema(z.object({ n: z.literal(3) })))).toEqual({ type: "object", properties: { n: { type: "number", enum: [3] } }, required: ["n"], additionalProperties: false });
    const { tools } = commandTools(db(), { today: "2026-03-20" });
    const sent = JSON.stringify(tools.map((t) => openAiSchema(z.toJSONSchema(t.input))));
    expect(sent).not.toContain('"const"');
    // 偵測續約's 3 or 12
    expect(JSON.stringify(openAiSchema(z.toJSONSchema(tools.find((t) => t.name === "propose_renewal")!.input)))).toContain('"enum":[3,12]');
  });

  it("OPENAI_MODEL and OPENAI_BASE_URL change the request", async () => {
    const sent: { url: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit) => {
      sent.push({ url: urlOf(input), body: JSON.parse(init.body as string) });
      return answer({ results: [] });
    });
    await classify(envWith(aiKeys, { OPENAI_MODEL: "gpt-6.2-astra", OPENAI_BASE_URL: "https://gateway.example.com/openai" }));
    expect(sent[0]).toMatchObject({ url: "https://gateway.example.com/openai/responses", body: { model: "gpt-6.2-astra" } });
  });

  it("a refusal, a cut-off answer, an answer that does not fit the schema and a timeout are the same errors as Claude's", async () => {
    const cases: [() => Response | Promise<Response>, string][] = [
      [() => response([{ type: "refusal", refusal: "I can't help with that." }]), "AI 拒絕回答這個請求"],
      [() => response([], { status: "incomplete", incomplete_details: { reason: "content_filter" } }), "AI 拒絕回答這個請求"],
      [() => response([{ type: "output_text", text: '{"results":[', annotations: [] }], { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }), "AI 的回答太長被截斷了"],
      [() => answer({ results: [{ id: "T1" }] }), "AI 回傳的內容不完整"],
      [() => response([{ type: "output_text", text: "not json", annotations: [] }]), "AI 回傳的內容不完整"],
      [() => response([]), "AI 回傳的內容不完整"],
      [() => Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")), "AI 太久沒有回應"],
    ];
    for (const [reply, error] of cases) {
      fakeProviders({ openai: reply });
      await expect(classify(KEYS)).rejects.toThrow(new RegExp(`^${error}$`));
    }
  });

  it("an HTTP error is retried once, then fails with its status and OpenAI's error code, never the key", async () => {
    const sent = fakeProviders({ openai: () => Response.json({ error: { message: "Incorrect API key provided: test-o***", type: "invalid_request_error", code: "invalid_api_key" } }, { status: 500 }) });
    const err = await classify(KEYS).catch((e: Error) => e);
    expect((err as Error).message).toBe("OpenAI 回應 HTTP 500（invalid_api_key）");
    expect(sent).toHaveLength(2);
    // A client error is not retried
    const again = fakeProviders({ openai: () => Response.json({ error: { code: "model_not_found" } }, { status: 404 }) });
    await expect(classify(KEYS)).rejects.toThrow("OpenAI 回應 HTTP 404（model_not_found）");
    expect(again).toHaveLength(1);
  });

  it("without OPENAI_API_KEY it fails before anything is sent, and does not fall back to Claude", async () => {
    const sent = fakeProviders({});
    await expect(classify(envWith(aiKeys, { OPENAI_API_KEY: undefined }))).rejects.toThrow(/^沒有設定 OPENAI_API_KEY$/);
    expect(sent).toHaveLength(0);
  });
});

describe("the setting chooses who answers", () => {
  const mercury = (async () => Response.json({ accounts: [] })) as typeof fetch;

  it("the jobs classify with the primary AI the settings name, read when they run", async () => {
    const sent = fakeProviders({
      openai: () => answer({ results: [{ id: a.id, category_code: "6200", confidence: 0.5, reason: "r" }] }),
      anthropic: () => message([{ type: "text", text: JSON.stringify({ results: [{ id: b.id, category_code: "6200", confidence: 0.5, reason: "r" }] }) }]),
    });
    const a = await upsertSourceTxn(db(), src({ payee_raw: "Example One" }));
    await setSetting(db(), "ai_provider", "openai");
    expect((await runSync(KEYS, { fetch: mercury })).ai.stats).toMatchObject({ classified: 1 });
    expect(await one("SELECT classified_by FROM transactions WHERE id = ?", a.id)).toEqual({ classified_by: "ai:gpt-6.2-sol" });

    const b = await upsertSourceTxn(db(), src({ payee_raw: "Example Two" }));
    await setSetting(db(), "ai_provider", "claude");
    expect((await runSync(KEYS, { fetch: mercury })).ai.stats).toMatchObject({ classified: 1 });
    expect(await one("SELECT classified_by FROM transactions WHERE id = ?", b.id)).toEqual({ classified_by: "ai:claude-opus-5-5" });
    expect(sent.map((s) => new URL(s.url).host)).toEqual(["api.openai.com", "api.anthropic.com"]);
  });

  it("OpenAI chosen without its key: the 分類 job fails into an 警示 and the 交易 waits, nothing goes to Claude", async () => {
    const sent = fakeProviders({});
    const t = await upsertSourceTxn(db(), src({ payee_raw: "Example One" }));
    await setSetting(db(), "ai_provider", "openai");
    const r = await runSync(envWith(aiKeys, { OPENAI_API_KEY: undefined }), { fetch: mercury });
    expect(r.ai.stats).toMatchObject({ classified: 0, failed: 1 });
    expect((await openAlerts(db())).find((a) => a.kind === "ai_failed")!.message).toBe("AI 分類失敗，交易已留在待確認：沒有設定 OPENAI_API_KEY");
    expect(await one("SELECT classified_by, review_status FROM transactions WHERE id = ?", t.id)).toEqual({ classified_by: null, review_status: "needs_review" });
    expect(sent).toHaveLength(0);
  });

  it("a stored value 設定 never writes is read as the default, Claude", async () => {
    const sent = fakeProviders({});
    await setSetting(db(), "ai_provider", "constructor" as "claude");
    expect(await classify(KEYS)).toEqual({ model: "claude-opus-5-5", results: [] });
    expect(sent.map((s) => new URL(s.url).host)).toEqual(["api.anthropic.com"]);
  });

});

describe("what is missing (aiReadiness)", () => {
  const NONE = envWith(aiKeys, { ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined });

  it("lists the providers 設定 offers, each with the model it uses here", () => {
    expect(aiReadiness(KEYS, "claude").providers).toEqual([
      { id: "claude", label: "Claude (Anthropic)", name: "Claude", model: "claude-opus-5-5", modelVar: "AI_MODEL" },
      { id: "openai", label: "OpenAI", name: "OpenAI", model: "gpt-6.2-sol", modelVar: "OPENAI_MODEL" },
    ]);
    const models = aiReadiness(envWith(aiKeys, { AI_MODEL: "claude-example", OPENAI_MODEL: "gpt-example" }), "openai").providers.map((p) => p.model);
    expect(models).toEqual(["claude-example", "gpt-example"]);
  });

  it("the chosen provider's key is the one 分類, 偵測續約 and the AI 指令 need; the other provider's is not asked for", () => {
    expect(aiReadiness(KEYS, "claude").primaryKeyMissing).toBeNull();
    expect(aiReadiness(envWith(aiKeys, { OPENAI_API_KEY: undefined }), "claude").primaryKeyMissing).toBeNull();
    expect(aiReadiness(NONE, "claude").primaryKeyMissing).toBe("ANTHROPIC_API_KEY");
    expect(aiReadiness(KEYS, "openai").primaryKeyMissing).toBeNull();
    expect(aiReadiness(envWith(aiKeys, { ANTHROPIC_API_KEY: undefined }), "openai").primaryKeyMissing).toBeNull();
    expect(aiReadiness(NONE, "openai").primaryKeyMissing).toBe("OPENAI_API_KEY");
    // There is no second key to name: the AI 指令 follows the same choice
    expect(aiReadiness(NONE, "openai")).not.toHaveProperty("commandKeyMissing");
  });

  it("an empty key counts as missing", () => {
    expect(aiReadiness(envWith(aiKeys, { OPENAI_API_KEY: "" }), "openai")).toMatchObject({ primaryKeyMissing: "OPENAI_API_KEY" });
  });
});

describe("設定頁", () => {
  it("offers Claude and OpenAI, Claude by default; the choice is saved with an 操作紀錄 entry", async () => {
    const page = await html("/settings");
    expect(page).toContain('<label for="settings-ai_provider">AI 分類、偵測續約和 AI 指令用哪一家的 AI</label><div class="small muted" id="settings-ai_provider-help">已經開始的 AI 指令對話繼續用原本那一家</div>');
    expect(page).not.toContain("AI 指令一律用 Claude");
    expect(page).toContain('<option value="claude" selected="">Claude (Anthropic)</option>');
    expect(page).toContain('<option value="openai">OpenAI</option>');
    expect((await getSettings(db())).ai_provider).toBe("claude");

    const form = { large_amount: "5000", confidence_threshold: "0.85", ai_trust_min_confirmed: "2", ai_provider: "openai" };
    expect((await post("/settings", form, { env: KEYS })).status).toBe(303);
    expect((await getSettings(db())).ai_provider).toBe("openai");
    const [h] = await auditHistory(db(), "settings", "settings");
    expect([JSON.parse(h.before_json!), JSON.parse(h.after_json!)]).toEqual([{ ai_provider: "claude" }, { ai_provider: "openai" }]);
    expect(changeLines(h)).toEqual(["AI 分類、偵測續約和 AI 指令用哪一家的 AI：Claude → OpenAI"]);
    expect(await html("/settings", { env: KEYS })).toContain('<option value="openai" selected="">OpenAI</option>');

    // A form without the field leaves the choice alone; an unknown provider is refused
    await post("/settings", { large_amount: "5000", confidence_threshold: "0.85", ai_trust_min_confirmed: "2" });
    expect((await getSettings(db())).ai_provider).toBe("openai");
    expect((await post("/settings", { ...form, ai_provider: "other" })).status).toBe(400);
    expect(await count("audit_log WHERE entity = 'settings'")).toBe(1);
  });

  it("shows what is missing and the models in use, as aiReadiness answers", async () => {
    await setSetting(db(), "ai_provider", "openai");
    const page = await html("/settings", { env: envWith({ AI_MODEL: "claude-example", OPENAI_MODEL: "gpt-example" }) });
    expect(page).toContain('<div class="alert error"><span>沒有設定 OPENAI_API_KEY：AI 分類、偵測續約和 AI 指令會失敗（分類失敗時交易留在待確認，並記一筆警示）。');
    // The AI 指令 follows the choice too, so Claude's key is not asked for
    expect(page).not.toContain("ANTHROPIC_API_KEY：");
    expect(page).toContain("AI 模型：Claude 用 claude-example、OpenAI 用 gpt-example（在 wrangler.jsonc 的 AI_MODEL、OPENAI_MODEL 修改）。");
    // Nothing missing, nothing said
    expect(await html("/settings", { env: KEYS })).not.toContain("沒有設定");
  });
});
