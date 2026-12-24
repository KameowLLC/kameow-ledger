import { applyD1Migrations, env, reset } from "cloudflare:test";
import { Hono } from "hono";
import type { AiPorts } from "../src/ai";
import { app } from "../src/app";
import { getTurn } from "../src/command/conversation";
import { runTurn, startTurn, type AgentTurn, type CommandAgent, type TurnRunner } from "../src/command/run";
import type { Env } from "../src/env";
import { applyClassification, getTxn, updateTxnByUser, type SourceTxn } from "../src/ledger/write";
import type { MercurySource } from "../src/sync/mercury-source";
import type { StripeConnect } from "../src/sync/stripe-source";
import type { Settings } from "../src/settings";
import { nowIso } from "../src/lib/util";
import { envWith, noSignIn } from "./env";

export const db = () => env.DB;

/** The database as it is, except that `meanwhile` lands first when `when` first says so. */
export function racing(when: { batch: true } | { read: (sql: string) => boolean }, meanwhile: () => Promise<unknown>): D1Database {
  let fired = false;
  const fire = async () => {
    if (fired) return;
    fired = true;
    await meanwhile();
  };
  return new Proxy(db(), {
    get(target, key) {
      if (key === "batch" && "batch" in when) return async (stmts: D1PreparedStatement[]) => (await fire(), target.batch(stmts));
      if (key === "prepare" && "read" in when)
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!when.read(sql)) return stmt;
          return { bind: (...v: unknown[]) => ({ first: async () => (await fire(), stmt.bind(...v).first()) }) };
        };
      const v: unknown = Reflect.get(target, key);
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

/** The database as it is, counting the statements prepared: D1 allows a request 1,000 queries. */
export function countedDb(): { db: D1Database; statements: () => number } {
  let n = 0;
  const counted = new Proxy(db(), {
    get(target, key) {
      if (key === "prepare") n++;
      const v: unknown = Reflect.get(target, key);
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  return { db: counted, statements: () => n };
}

/** 每個測試都從全新的資料庫開始。 */
export async function freshDb() {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.prepare("INSERT INTO money_accounts (id, name, kind, source, external_id, opening_date) VALUES ('chk', 'Checking', 'bank', 'mercury', 'A1', '2025-01-01'), ('sav', 'Savings', 'bank', 'mercury', 'A2', '2025-01-01')").run();
}

let seq = 0;
export function src(over: Partial<SourceTxn> = {}): SourceTxn {
  seq++;
  return {
    source: "mercury",
    external_id: `ext-${seq}`,
    account_id: "chk",
    status: "posted",
    date: "2026-03-10",
    source_ts: "2026-03-10T18:00:00Z",
    amount_cents: -4900,
    payee_raw: "GitHub",
    description: "GITHUB.COM",
    raw_json: "{}",
    ...over,
  };
}

/**
 * Files a 交易 under a 會計科目 the way the system does, through src/ledger/write.ts, so the row is one the write
 * produces. Without `ai`, the owner filed it: confirmed (any 會計科目 but 待分類), classified_by 'user'. With `ai`,
 * the AI filed it ("ai:test"), passed on its own ("auto") or waiting in 待確認, with the confidence given.
 */
export async function categorise(id: string, code: string, ai?: { review: "auto" | "needs_review"; confidence?: number }): Promise<void> {
  if (!ai) {
    await updateTxnByUser(env.DB, id, { category_code: code });
    return;
  }
  const t = await getTxn(env.DB, id);
  if (!t || !(await applyClassification(env.DB, t, { code, review: ai.review, by: "ai:test", confidence: ai.confidence }))) {
    throw new Error(`categorise: ${id} is not open to automatic 分類`);
  }
}

/**
 * A month that is already closed: the state a test starts from, written straight into period_locks without the close
 * check (most callers lock a month that still has 待確認 交易 on purpose). Closing itself is tested through lockPeriod.
 */
export const lock = (period: string) => env.DB.prepare("INSERT INTO period_locks (period, locked_at) VALUES (?, ?)").bind(period, nowIso()).run();
/** The bank reports this balance for an account, and the sync read every 交易 behind it, as the sync writes it. */
export const bankReports = (accountId: string, cents: number, at = nowIso()) =>
  env.DB.prepare("UPDATE money_accounts SET source_balance_cents = ?1, source_balance_at = ?2, last_synced_at = ?2, sync_position = NULL WHERE id = ?3").bind(cents, at, accountId).run();
export const one = <T = Record<string, unknown>>(sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).first<T>();
export const count = async (sql: string, ...binds: unknown[]) => (await one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`, ...binds))!.n;

/**
 * A whole set of fake AI: the ports given, and the others fail when called, so no test reaches Claude. The same set
 * goes to the site (`withAi`), the jobs (`runSync(env, { ai })`) and the AI 指令 (`runTurn(..., ai.commandAgent, ...)`).
 */
export function fakeAi(ports: Partial<AiPorts> = {}): AiPorts {
  const fail = async () => { throw new Error("這個測試沒有準備假的 AI"); };
  return { classifier: fail, commandAgent: fail, ...ports };
}

/** 網站，但 AI 換成假的（不會打 Claude）。用法和 app 一樣：withAi(ports).request(url, init, env)。 */
export function withAi(ports: Partial<AiPorts>) {
  const t = new Hono<{ Bindings: Env; Variables: { ai: AiPorts } }>();
  t.use("*", async (c, next) => {
    c.set("ai", fakeAi(ports));
    await next();
  });
  t.route("/", app);
  return t;
}

/** 對網站發請求的選項。預設是本機免登入（DEV_NO_AUTH）、同源的 Origin、測試的 env。 */
export interface RequestOpts {
  /** Another environment (test/env.ts). It needs no sign-in unless `auth` says so */
  env?: Env;
  /** true：照正式環境驗證登入，不加 DEV_NO_AUTH */
  auth?: boolean;
  method?: string;
  /** 會蓋掉預設的標頭；值是 undefined 的標頭不送（例如不送 Origin） */
  headers?: Record<string, string | undefined>;
  /** 換成假的 AI */
  ai?: Partial<AiPorts>;
}

const send = (path: string, o: RequestOpts, init: { method: string; body?: URLSearchParams; origin: boolean }) => {
  const headers = Object.fromEntries(
    Object.entries({ ...(init.origin ? { Origin: "http://localhost" } : {}), ...o.headers }).filter((e): e is [string, string] => e[1] !== undefined),
  );
  const e = envWith(o.env ?? {}, o.auth ? {} : noSignIn);
  return (o.ai ? withAi(o.ai) : app).request(`http://localhost${path}`, { method: init.method, body: init.body, headers }, e);
};

export const get = (path: string, o: RequestOpts = {}) => send(path, o, { method: o.method ?? "GET", origin: false });
/** 送表單。預設帶同源的 Origin。 */
export const post = (path: string, body: Record<string, string> = {}, o: RequestOpts = {}) =>
  send(path, o, { method: o.method ?? "POST", body: new URLSearchParams(body), origin: true });
/** 讀頁面的 HTML */
export const html = async (path: string, o: RequestOpts = {}) => (await get(path, o)).text();

const decoded = (s: string | null) => (s ?? "").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

/** What a browser sends from `page`'s form to `action`, with nothing changed in it: its hidden fields too. */
export async function fieldsOf(page: string, action: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const form = `form[action="${action}"]`;
  let select = "";
  await new HTMLRewriter()
    .on(`${form} input`, {
      element(e) {
        const name = e.getAttribute("name");
        if (name && (e.getAttribute("type") !== "checkbox" || e.hasAttribute("checked"))) out[name] = decoded(e.getAttribute("value"));
      },
    })
    .on(`${form} select`, { element(e) { select = e.getAttribute("name")!; } })
    .on(`${form} option`, { element(e) { if (e.hasAttribute("selected") || !(select in out)) out[select] = decoded(e.getAttribute("value")); } })
    .on(`${form} textarea`, {
      element(e) { select = e.getAttribute("name")!; out[select] = ""; },
      text(t) { out[select] += decoded(t.text); },
    })
    .transform(new Response(page))
    .text();
  return out;
}

/** 直接寫一個設定值，不留操作紀錄、不觸發重新檢查（準備測試資料用；網站上的儲存走 saveSettings）。 */
export async function setSetting<K extends keyof Settings>(db: D1Database, key: K, value: Settings[K]) {
  await db
    .prepare("INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at")
    .bind(key, JSON.stringify(value), nowIso())
    .run();
}

/** 一筆排程紀錄（例如上次同步、上次備份）。 */
export const jobRun = (r: { id: string; job: string; status: "running" | "ok" | "failed"; started: string; finished?: string | null; stats?: unknown; error?: string | null }) =>
  env.DB.prepare("INSERT INTO sync_runs (id, job, started_at, finished_at, status, stats_json, error) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(r.id, r.job, r.started, r.finished ?? null, r.status, r.stats === undefined ? null : typeof r.stats === "string" ? r.stats : JSON.stringify(r.stats), r.error ?? null)
    .run();

/** A 立刻同步 row, as if its attempt (named like the row) started at `started` and has not reported since. */
export const syncRequest = (id: string, started: string, status: "running" | "done" | "failed" = "running") =>
  env.DB.prepare("INSERT INTO sync_requests (id, started_at, status, attempt, alive_at) VALUES (?, ?, ?, ?, ?)").bind(id, started, status, id, started).run();

/** A Workflow binding that starts nothing and remembers what it was asked to start (the id is the attempt). */
export function fakeWorkflow<P>() {
  const created: { id: string; params: P }[] = [];
  const create = async (o?: WorkflowInstanceCreateOptions<P>) => {
    created.push({ id: o!.id!, params: o!.params! });
    return {} as WorkflowInstance;
  };
  return { created, create, binding: { create } as unknown as Workflow<P> };
}

/**
 * A fake AI for the AI 指令: each call follows the next script, calling the tools given in order (a propose_* tool makes
 * a 提案, as the real AI would) and answering; `seen` records what each call was given.
 */
export const scripted = (...turns: { steps?: [string, unknown][]; answer?: string }[]) => {
  const seen: AgentTurn[] = [];
  const agent: CommandAgent = async (req) => {
    const t = turns[seen.length] ?? {};
    seen.push(req);
    for (const [name, input] of t.steps ?? []) {
      const tool = req.tools.find((x) => x.name === name)!;
      await tool.run(tool.input.parse(input));
    }
    return { model: "fake", answer: t.answer ?? "好了", messages: [{ turn: seen.length, text: req.text }] };
  };
  return { agent, seen };
};

/** A runner that answers at once, inside the same request; the Workflow instance id is the attempt. */
export const inline = (agent: CommandAgent): TurnRunner => ({
  create: async (o) => {
    await runTurn(env.DB, env.BUCKET, agent, { id: o!.params!.turnId, attempt: o!.id! }, { today: o!.params!.today });
    return {} as WorkflowInstance;
  },
});

/** Sends a message to the AI 指令 and has `agent` answer it at once: the conversation and the answered turn. */
export async function sendMessage(db: D1Database, bucket: R2Bucket, agent: CommandAgent, input: Parameters<typeof startTurn>[3], today: string) {
  const r = await startTurn(db, bucket, inline(agent), input, today);
  return { conversationId: r.conversationId, turn: (await getTurn(db, r.turn.id))! };
}

/** The address a stubbed `fetch` was called with. `String(input)` would give "[object Request]" for a Request. */
export const urlOf = (input: RequestInfo | URL): string => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

/**
 * The site, with Mercury replaced by `source` (usually `memoryMercury(...)`), so a request never reaches Mercury. Used
 * like app: withMercury(source).request(url, init, env).
 */
export function withStripe(connect: StripeConnect) {
  const t = new Hono<{ Bindings: Env; Variables: { stripe: StripeConnect } }>();
  t.use("*", async (c, next) => {
    c.set("stripe", connect);
    await next();
  });
  t.route("/", app);
  return t;
}

export function withMercury(source: MercurySource) {
  const t = new Hono<{ Bindings: Env; Variables: { mercury: MercurySource } }>();
  t.use("*", async (c, next) => {
    c.set("mercury", source);
    await next();
  });
  t.route("/", app);
  return t;
}
