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

/** The address, if it is a whole one that starts with https:// */
const site = (url) => (URL.canParse(url) && new URL(url).protocol === "https:" ? new URL(url) : undefined);

/**
 * The settings of `target` with what follows from them filled in:
 * - The backup exports the database the Worker uses, and mails link to the site's address. A file from before may state
 *   the two as well, but not differently; with several custom domains, SITE_URL says which. A site without one states its
 *   address itself.
 * - A Workflow is named after the Worker, as in `base`. The name is unique in the account, so two Workers cannot share it.
 * - With a sender there is mail, so the Worker gets the binding. The one in `base` is an example, not a sender.
 */
function complete(target, settings, base, own) {
  const { name, vars } = settings;
  const id = settings.d1_databases.find((d) => d.binding === "DB").database_id;
  const domains = settings.routes.filter((route) => route.custom_domain).map((route) => site(`https://${route.pattern}`)?.origin);
  const sender = own.vars?.STATUS_EMAIL_FROM ?? "";
  const differ = (stated, from) => new Error(`${target}: ${stated} and ${from} differ. Check ${from}, then delete ${stated}: it is taken from there.`);
  if (vars.D1_DATABASE_ID && vars.D1_DATABASE_ID !== id) throw differ("D1_DATABASE_ID", "database_id");
  if (vars.SITE_URL && domains.length && !domains.includes(site(vars.SITE_URL)?.origin)) throw differ("SITE_URL", "routes");
  if (vars.SITE_URL && !site(vars.SITE_URL)) throw new Error(`${target}: SITE_URL has to be a whole address, with https:// in front.`);
  if (sender && !domains.length && !vars.SITE_URL)
    throw new Error(`${target}: mails link to the site, and routes has no custom domain to take its address from. Give it in vars, as SITE_URL.`);
  const named = ({ binding }) => own.workflows?.some((w) => w.binding === binding && w.name);
  return {
    ...settings,
    workflows: settings.workflows.map((w) => (named(w) ? w : { ...w, name: w.name.replace(base.name, name) })),
    send_email: own.send_email ?? (sender ? [{ name: "EMAIL" }] : []),
    vars: { ...vars, STATUS_EMAIL_FROM: sender, D1_DATABASE_ID: id, ...(domains.length && { SITE_URL: vars.SITE_URL ? site(vars.SITE_URL).origin : domains[0] }) },
  };
}

/** What a Worker has to itself. With one of these the same, staging would sync the sandbox into the books, or take production's place. */
const OWNED = {
  name: (s) => [s.name],
  "d1_databases.database_id": (s) => s.d1_databases.map((d) => d.database_id),
  "r2_buckets.bucket_name": (s) => s.r2_buckets.map((b) => b.bucket_name),
  "workflows.name": (s) => s.workflows.map((w) => w.name),
};

/** The hosts and the paths a route answers: two patterns, in which `*` stands for anything. A custom domain answers every path. */
function answers(route) {
  const [host, ...path] = (route.pattern ?? route).toLowerCase().replace(/^[^/]*:\/\//, "").split("/");
  return [host, route.custom_domain || !path.length ? "*" : path.join("/")];
}

/** The page its mails link to, as a route's two patterns */
function linked({ vars }) {
  if (!vars.SITE_URL) return [];
  const { hostname, pathname } = new URL(vars.SITE_URL);
  return [answers(`${hostname}${pathname.replace(/\/*$/, "/")}`)];
}

/** Whether something fits both patterns */
function meet(a, b) {
  if (!a || !b) return /^\**$/.test(a + b);
  if (a[0] === "*") return meet(a.slice(1), b) || meet(a, b.slice(1));
  if (b[0] === "*") return meet(b, a);
  return a[0] === b[0] && meet(a.slice(1), b.slice(1));
}

/** The settings of an installation: its own over those here, completed for production and staging, which share nothing. */
export function merge(base, own) {
  const { env, ...rest } = over(base, own);
  const production = complete("production", rest, base, own);
  const staging = complete("staging", env.staging, base.env.staging, own.env?.staging ?? {});
  const taken = production.routes.map(answers);
  const share = (ours, theirs) => ours.some((a) => theirs.some((b) => a.every((part, i) => meet(part, b[i]))));
  if (share(staging.routes.map(answers), taken)) throw new Error("staging: routes takes requests of production's. Give staging an address of its own.");
  const same = Object.keys(OWNED).filter((what) => OWNED[what](staging).some((value) => OWNED[what](production).includes(value)));
  if (share(linked(staging), [...taken, ...linked(production)])) same.push("vars.SITE_URL");
  if (same.length) throw new Error(`staging: ${same[0]} is production's. Give staging its own.`);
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
    // What staging was given, and nothing that is only in this folder, whatever this computer's git was told to leave out
    run("git", ["fetch", "--quiet", "origin", "main"], { cwd: PRIVATE });
    if (spawnSync("git", ["diff", "--quiet", "--ignore-submodules=untracked", "FETCH_HEAD"], { cwd: PRIVATE }).status !== 0)
      stop("Not deployed. Production gets what main has on GitHub, and this folder differs: pull, or commit and push, first.");
    const files = (cwd, ...which) => {
      const { status, stdout } = spawnSync("git", ["ls-files", ...which], { cwd, encoding: "utf8" });
      if (status !== 0) stop("Not deployed. git cannot say which files are its own.");
      return stdout.split("\n").filter(Boolean);
    };
    // git diff takes these for unchanged: marked assume-unchanged or skip-worktree
    const unseen = [PRIVATE, APP].flatMap((cwd) => files(cwd, "-v").filter((line) => !line.startsWith("H ")).map((line) => (cwd === APP ? "app/" : "") + line.slice(2)));
    if (unseen.length)
      stop(`Not deployed. git was told not to look at ${unseen.join(", ")}. Undo that (git update-index --no-skip-worktree, or --no-assume-unchanged), and see what changed.`);
    // Nor does it say anything of a file git does not know. In migrations/ one that is ignored counts too, whoever ignores
    // it: wrangler applies every one it finds there
    const others = (...which) => files(APP, "--others", ...which);
    const unknown = new Set([...others("--exclude-per-directory=.gitignore"), ...others("migrations/*.sql")]);
    if (unknown.size) stop(`Not deployed. app/ has files that are not in kameow-ledger: ${[...unknown].join(", ")}`);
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
