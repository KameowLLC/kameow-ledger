// The site: the middleware every request goes through, the error handler, then the routes. Each page is a module of
// its own (src/pages/), mounted below the middleware so none of its routes can answer before the sign-in and Origin
// checks; the only routes that skip sign-in are the Mercury and Stripe webhooks, which check their sender's signature instead.
import { Hono } from "hono";
import { aiPorts } from "./ai";
import { verifyAccess } from "./auth";
import { browserLang, inLang, msg, say } from "./i18n";
import { LedgerError, forLog } from "./lib/errors";
import { accountsRoutes } from "./pages/accounts";
import { activityRoutes } from "./pages/activity";
import { categoriesRoutes } from "./pages/categories";
import { commandRoutes } from "./pages/command";
import { deadlinesRoutes } from "./pages/deadlines";
import { overviewRoutes } from "./pages/overview";
import type { AppEnv } from "./pages/page";
import { periodsRoutes } from "./pages/periods";
import { reconciliationRoutes } from "./pages/reconciliation";
import { reportsRoutes } from "./pages/reports";
import { reviewRoutes } from "./pages/review";
import { rulesRoutes } from "./pages/rules";
import { settingsRoutes } from "./pages/settings";
import { transactionsRoutes } from "./pages/transactions";
import { txnDetailRoutes } from "./pages/txn-detail";
import { getSettings } from "./settings";
import { httpMercury } from "./sync/mercury-source";
import { httpStripes } from "./sync/stripe-source";
import { handleStripeWebhook } from "./stripe-webhook";
import { sendRedirects } from "./views/send";
import { handleMercuryWebhook } from "./webhook";

export const app = new Hono<AppEnv>();

// ---- Middleware ----

// The AI: kept when an outer app (a test) has set it, otherwise the one set the jobs and Workflows use too
app.use("*", async (c, next) => {
  if (!c.get("ai")) c.set("ai", aiPorts(c.env));
  await next();
});

// Mercury: kept when an outer app (a test) has set it, otherwise its API
app.use("*", async (c, next) => {
  if (!c.get("mercury")) c.set("mercury", httpMercury(c.env));
  await next();
});

// Stripe: kept when an outer app (a test) has set it, otherwise its API
app.use("*", async (c, next) => {
  if (!c.get("stripe")) c.set("stripe", httpStripes());
  await next();
});

// Security headers, on every answer
app.use("*", async (c, next) => {
  await next();
  c.header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "same-origin");
  c.header("Cache-Control", "no-store");
});

// A redirect answered to a form the script sent (src/views/send.tsx)
app.use("*", sendRedirects);

// The language of an answer before the settings are read (a refused sign-in): the browser's
app.use("*", (c, next) => inLang(browserLang(c.req.header("Accept-Language")), next));

// Sign-in (Cloudflare Access, or DEV_NO_AUTH on localhost only: src/auth.ts), then the site's own Origin on every
// request that is not GET or HEAD. The Mercury and Stripe webhooks skip sign-in and check their sender's signature
// instead (Cloudflare Access needs a Bypass for their paths too).
const WEBHOOK_PATH = "/webhooks/mercury";
const STRIPE_WEBHOOK_PATH = /^\/webhooks\/stripe\/[^/]+$/;
app.use("*", async (c, next) => {
  if ((c.req.path === WEBHOOK_PATH || STRIPE_WEBHOOK_PATH.test(c.req.path)) && c.req.method === "POST") return next();
  const auth = await verifyAccess(c.req.raw, c.env);
  if (!auth.ok) return c.text(say("{name}：{value}", { name: 403, value: auth.reason }), 403);
  if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.header("Origin") !== new URL(c.req.url).origin) {
    return c.text(say("{name}：{value}", { name: 403, value: msg("來源不符") }), 403);
  }
  // Signed in: the owner's settings, read once for the request, and all it answers in their language
  const settings = await getSettings(c.env.DB);
  c.set("settings", settings);
  await inLang(settings.language, next);
});

// ---- Error handler ----

app.onError((e, c) => {
  if (e instanceof LedgerError) return c.text(e.message, e.status);
  // Never the error itself: its message can name a payee and an amount
  console.error(forLog(e));
  return c.text(say("伺服器發生錯誤"), 500);
});

// ---- Routes ----

app.post(WEBHOOK_PATH, async (c) => {
  const r = await handleMercuryWebhook(c.env, await c.req.text(), c.req.header("Mercury-Signature") ?? null, c.var.mercury);
  return c.text(r.message, r.status);
});

app.post("/webhooks/stripe/:account", async (c) => {
  const r = await handleStripeWebhook(c.env, c.req.param("account"), await c.req.text(), c.req.header("Stripe-Signature") ?? null, c.var.stripe);
  return c.text(r.message, r.status);
});

// The pages, in the sidebar's order. 交易 comes before 交易明細: its /transactions/export.csv and /transactions/new
// must match before /transactions/:id does.
app.route("/", overviewRoutes);
app.route("/", commandRoutes);
app.route("/", transactionsRoutes);
app.route("/", txnDetailRoutes);
app.route("/", reviewRoutes);
app.route("/", reportsRoutes);
app.route("/", reconciliationRoutes);
app.route("/", periodsRoutes);
app.route("/", deadlinesRoutes);
app.route("/", categoriesRoutes);
app.route("/", rulesRoutes);
app.route("/", accountsRoutes);
app.route("/", settingsRoutes);
app.route("/", activityRoutes);
