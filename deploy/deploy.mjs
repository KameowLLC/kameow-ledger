// Deploys this version of kameow-ledger with the settings of the private repository it is a submodule of. That
// repository's deploy.sh runs it:
//
//   node app/deploy/deploy.mjs staging | production
//
// The private wrangler.jsonc has the shape of the one here and holds only the values that differ. Merged, with what follows
// from them filled in, the two are app/wrangler.deploy.json, which wrangler reads. See docs/deployment.md.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const APP = fileURLToPath(new URL("../", import.meta.url));
const PRIVATE = fileURLToPath(new URL("../../", import.meta.url));

/** JSON with comments and trailing commas, as wrangler reads it. Both patterns step over strings. */
export const parse = (text) =>
  JSON.parse(
    text
      .replace(/("(?:\\.|[^"\\])*")|\/\/.*|\/\*[^]*?\*\//g, "$1")
      .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, "$1"),
  );

/** `own` over `base`: objects key by key, bindings by their name; any other list or value is replaced. */
function over(base, own, path = "") {
  if (Array.isArray(own)) {
    if (!own[0]?.binding) return own;
    const unknown = own.find((item) => !base?.some((b) => b.binding === item.binding));
    if (unknown) throw new Error(`${path}: app/wrangler.jsonc has no binding ${unknown.binding}`);
    return base.map((b) => over(b, own.find((item) => item.binding === b.binding) ?? {}, path));
  }
  if (own === null || typeof own !== "object") return own;
  const merged = { ...base };
  for (const [key, value] of Object.entries(own)) merged[key] = over(base?.[key], value, path ? `${path}.${key}` : key);
  return merged;
}

const host = (url) => (URL.canParse(url) ? new URL(url).host : undefined);

/**
 * The settings of `target` with what follows from them filled in:
 * - The backup exports the database the Worker uses, and mails link to the site's address. A file from before may state
 *   the two as well, but not differently. A site without a custom domain states its address itself.
 * - A Workflow is named after the Worker, as in `base`. The name is unique in the account, so two Workers cannot share it.
 * - With a sender there is mail, so the Worker gets the binding.
 */
function complete(target, settings, base, own) {
  const { name, vars } = settings;
  const id = settings.d1_databases.find((d) => d.binding === "DB").database_id;
  const domain = settings.routes.find((route) => route.custom_domain)?.pattern;
  const differ = (stated, from) => new Error(`${target}: ${stated} and ${from} differ. Check ${from}, then delete ${stated}: it is taken from there.`);
  if (vars.D1_DATABASE_ID && vars.D1_DATABASE_ID !== id) throw differ("D1_DATABASE_ID", "database_id");
  if (vars.SITE_URL && domain && host(vars.SITE_URL) !== host(`https://${domain}`)) throw differ("SITE_URL", "routes");
  if (vars.STATUS_EMAIL_FROM && !domain && !vars.SITE_URL)
    throw new Error(`${target}: mails link to the site, and routes has no custom domain to take its address from. Give it in vars, as SITE_URL.`);
  const named = ({ binding }) => own.workflows?.some((w) => w.binding === binding && w.name);
  return {
    ...settings,
    workflows: settings.workflows.map((w) => (named(w) ? w : { ...w, name: w.name.replace(base.name, name) })),
    send_email: own.send_email ?? (vars.STATUS_EMAIL_FROM ? [{ name: "EMAIL" }] : []),
    vars: { ...vars, D1_DATABASE_ID: id, ...(domain && { SITE_URL: `https://${domain}` }) },
  };
}

/** What a Worker has to itself. With one of these the same, staging would sync the sandbox into the books, or take production's place. */
const OWNED = {
  name: (s) => [s.name],
  routes: (s) => s.routes.map((route) => route.pattern ?? route),
  "d1_databases.database_id": (s) => s.d1_databases.map((d) => d.database_id),
  "r2_buckets.bucket_name": (s) => s.r2_buckets.map((b) => b.bucket_name),
  "workflows.name": (s) => s.workflows.map((w) => w.name),
};

/** The settings of an installation: its own over those here, completed for production and staging, which share nothing. */
export function merge(base, own) {
  const { env, ...rest } = over(base, own);
  const production = complete("production", rest, base, own);
  const staging = complete("staging", env.staging, base.env.staging, own.env?.staging ?? {});
  for (const [what, of] of Object.entries(OWNED))
    if (of(staging).some((value) => of(production).includes(value))) throw new Error(`staging: ${what} is production's. Give staging its own.`);
  return { ...production, env: { ...env, staging } };
}

/** The first example value left in the settings of `target`, if any. */
export function exampleLeft({ env, ...production }, target) {
  const settings = JSON.stringify(target === "staging" ? env.staging : production);
  return settings.match(/REPLACE_WITH_\w+|([\w-]+[.@])*(?<![\w-])(example|yourteam\.cloudflareaccess)\.com(?![\w-])/)?.[0];
}

function stop(message) {
  console.error(message);
  process.exit(1);
}

function run(command, args, options) {
  const { status, error } = spawnSync(command, args, { cwd: APP, stdio: "inherit", ...options });
  if (error) stop(`${command}: ${error.message}`);
  if (status !== 0) process.exit(status ?? 1);
}

const ask = (question) =>
  new Promise((resolve) => {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    terminal.on("close", () => resolve("")); // the input ended without an answer
    terminal.question(question, (answer) => {
      resolve(answer);
      terminal.close();
    });
  });

async function deploy(target) {
  if (target !== "staging" && target !== "production") stop("usage: ./deploy.sh staging | production");

  const own = `${PRIVATE}wrangler.jsonc`;
  if (!existsSync(own)) stop(`${own} is missing. kameow-ledger is deployed from a private repository: see docs/deployment.md.`);
  let config;
  try {
    config = merge(parse(readFileSync(`${APP}wrangler.jsonc`, "utf8")), parse(readFileSync(own, "utf8")));
  } catch (error) {
    stop(`Not deployed. wrangler.jsonc: ${error.message}`);
  }
  const left = exampleLeft(config, target);
  if (left) stop(`Not deployed. The ${target} settings still have an example value: ${left}`);

  const version = spawnSync("git", ["log", "-1", "--format=%h %s"], { cwd: APP, encoding: "utf8" }).stdout.trim();
  console.log(`Version: ${version}`);
  if (target === "production") {
    // What staging was given, and nothing that is only in this folder
    run("git", ["fetch", "--quiet", "origin", "main"], { cwd: PRIVATE });
    if (spawnSync("git", ["diff", "--quiet", "FETCH_HEAD"], { cwd: PRIVATE }).status !== 0)
      stop("Not deployed. Production gets what main has on GitHub, and this folder differs: pull, or commit and push, first.");
    // git diff says nothing of a file git does not know, and wrangler applies every migration it finds
    const unknown = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: APP, encoding: "utf8" });
    if (unknown.status !== 0 || unknown.stdout) stop(`Not deployed. app/ has files that are not in kameow-ledger: ${unknown.stdout.trim().replaceAll("\n", ", ")}`);
    if ((await ask("Deploy it to production? [y/N] ")).trim().toLowerCase() !== "y") stop("Not deployed.");
  }

  writeFileSync(`${APP}wrangler.deploy.json`, `${JSON.stringify(config, null, 2)}\n`);
  const wrangler = (args, input) =>
    run(
      process.execPath,
      ["node_modules/wrangler/bin/wrangler.js", ...args, "--env", target === "staging" ? "staging" : "", "--config", "wrangler.deploy.json"],
      input && { input, stdio: ["pipe", "inherit", "inherit"] },
    );
  run("npm", ["ci", "--no-audit", "--no-fund"]);
  wrangler(["d1", "migrations", "apply", "DB", "--remote"]);
  wrangler(["deploy", "--message", version]);

  const file = `.secrets.${target}`;
  if (!existsSync(PRIVATE + file)) return;
  const keys = Object.entries(parseEnv(readFileSync(PRIVATE + file, "utf8"))).filter(([, value]) => value);
  if (!keys.length) return;
  wrangler(["secret", "bulk"], JSON.stringify(Object.fromEntries(keys)));
  console.log(`The Worker now has ${keys.map(([name]) => name).join(", ")}. Delete ${file}.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await deploy(process.argv[2]);
