// What every page module shares. A page module (src/pages/<page>.tsx) holds one page, laid out the same way in each:
// - its loader, `load…`: everything the page shows, read from the domain modules (no JSX);
// - its view, `…View`: renders what the loader read (no reads of its own);
// - its routes, `…Routes`: the page's GET, and the writes and fragments its controls send. A route parses the request,
//   calls the domain module (where any sequencing of domain steps lives) and answers: a redirect or the part of the page
//   that changed. A refusal is thrown, and the form that was sent shows it (src/views/send.tsx).
// src/app.tsx mounts the modules after its middleware and error handler, so a module adds neither of its own.
// View pieces more than one page uses are in src/views/.
import { Hono, type Context } from "hono";
import { html } from "hono/html";
import type { Child } from "hono/jsx";
import type { AiPorts } from "../ai";
import type { Env } from "../env";
import type { Settings } from "../settings";
import { toCsv } from "../reports/csv";
import { usesSandbox, type MercurySource } from "../sync/mercury-source";
import type { StripeConnect } from "../sync/stripe-source";
import { Layout } from "../views/ui";

/** The bindings, and what the middleware in src/app.tsx sets on every request: the AI, Mercury, Stripe, and the settings as the request found them. */
export type AppEnv = { Bindings: Env; Variables: { ai: AiPorts; mercury: MercurySource; stripe: StripeConnect; settings: Settings } };
export type C = Context<AppEnv>;

/** A page module's routes, mounted by src/app.tsx. */
export const pageRoutes = () => new Hono<AppEnv>();

// Hono 5 types every query value as possibly undefined; the page loaders take only the values that were sent
export const sentQuery = (q: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(q).filter((e): e is [string, string] => e[1] !== undefined));

/** A whole page: the site's layout (sidebar, the company name and theme from 設定) around the page's body. */
export const page = (c: C, title: string, body: Child) => {
  const s = c.var.settings;
  return c.html(html`<!doctype html>${(<Layout title={title} path={c.req.path} company={s.company_name} theme={s.theme} envName={c.env.ENV_NAME} sandbox={usesSandbox(c.env)}>{body}</Layout>)}`);
};

/** The page of this site a form was sent from, with its query. `new` only opens a dialog, and does not open it again. */
function sentFrom(c: C): URL | null {
  const from = c.req.header("HX-Current-URL") ?? c.req.header("Referer") ?? "";
  if (!URL.canParse(from)) return null;
  const at = new URL(from);
  if (at.origin !== new URL(c.req.url).origin) return null;
  at.searchParams.delete("new");
  at.hash = "";
  return at;
}

/**
 * The page `path` as the form was sent from it, with its query (the tab, the filter), to go back to. `path` itself when
 * the form came from elsewhere.
 */
export const backTo = (c: C, path: string): string => {
  const at = sentFrom(c);
  return at?.pathname === path ? path + at.search : path;
};

/** The page the form was sent from, whichever it is, to go back to: for a form every page has. As a whole address: a path can begin with //, which names another site */
export const openPage = (c: C): string => sentFrom(c)?.href ?? "/";

/** A CSV file to download. */
export const csv = (c: C, name: string, rows: unknown[][]) =>
  c.body(toCsv(rows), 200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"` });
