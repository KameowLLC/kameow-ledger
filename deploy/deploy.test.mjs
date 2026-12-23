// Goes through docs/deployment.md, from an empty folder to a deployment. git is the real one; npm, wrangler, gh and
// GitHub are stand-ins, so nothing leaves this machine.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { exampleLeft, merge, parse } from "./deploy.mjs";

const HERE = fileURLToPath(new URL("../", import.meta.url));
const base = parse(readFileSync(`${HERE}wrangler.jsonc`, "utf8"));
const template = readFileSync(`${HERE}deploy/template/wrangler.jsonc`, "utf8");
const filledIn = template
  .replaceAll(/REPLACE_WITH_\w+/g, "11111111-2222-3333-4444-555555555555")
  .replaceAll("example.com", "books.test")
  .replaceAll("yourteam", "myteam");

test("the settings are read with comments, trailing commas and slashes in strings", () => {
  const text = '// a "comment"\n{ "url": "https://books.test/a", /* and\nanother */ "list": [1, 2,], "quote": "\\"//", }';
  assert.deepEqual(parse(text), { url: "https://books.test/a", list: [1, 2], quote: '"//' });
});

test("a setting takes the place of the one in the code; everything else stays", () => {
  const own = {
    routes: [{ pattern: "books.test", custom_domain: true }],
    workflows: [{ binding: "COMMAND", name: "books-command" }],
    vars: { SITE_URL: "https://books.test" },
    env: { staging: { send_email: [], vars: { AI_MODEL: "other" } } },
  };
  const { staging } = base.env;
  assert.deepEqual(merge(base, own), {
    ...base,
    routes: own.routes,
    workflows: base.workflows.map((w) => (w.binding === "COMMAND" ? { ...w, name: "books-command" } : w)),
    vars: { ...base.vars, SITE_URL: "https://books.test" },
    env: { staging: { ...staging, send_email: [], vars: { ...staging.vars, AI_MODEL: "other" } } },
  });
});

test("a binding the code does not have is refused", () => {
  assert.throws(() => merge(base, { env: { staging: { r2_buckets: [{ binding: "BUKET" }] } } }), {
    message: "env.staging.r2_buckets: app/wrangler.jsonc has no binding BUKET",
  });
});

test("the template asks for every value that wrangler.jsonc only gives an example of", () => {
  const config = merge(base, parse(filledIn));
  assert.equal(exampleLeft(config, "production"), undefined);
  assert.equal(exampleLeft(config, "staging"), undefined);
});

test("a domain that only looks like an example is not one", () => {
  const left = (host) => exampleLeft({ env: {}, vars: { SITE_URL: `https://${host}` } }, "production");
  for (const host of ["ledger.my-example.com", "myexample.com", "example.company.test"]) assert.equal(left(host), undefined);
  for (const host of ["ledger.example.com", "example.com"]) assert.equal(left(host), host);
});

let dir, env, ledger;

const sh = (command, { cwd = ledger, input = "", ...more } = {}) => {
  const { status, stdout, stderr } = spawnSync("bash", ["-ec", command], { cwd, input, env: { ...env, ...more }, encoding: "utf8" });
  return { status, output: stdout + stderr };
};
const done = (command, options) => {
  const { status, output } = sh(command, options);
  assert.equal(status, 0, `${command}\n${output}`);
  return output.trim();
};
/** What npm and wrangler were asked to do, and what wrangler was given to read */
const calls = () => (existsSync(env.CALLS) ? readFileSync(env.CALLS, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ledger-deploy-"));
  ledger = join(dir, "ledger-private");
  env = {
    PATH: `${dir}/bin:${process.env.PATH}`,
    CALLS: join(dir, "calls"),
    HOME: dir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    ...Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((who) => [[`GIT_${who}_NAME`, "Someone"], [`GIT_${who}_EMAIL`, "someone@example.com"]])),
    // github.com is a folder here
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `url.file://${dir}/github/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
    GIT_CONFIG_KEY_1: "protocol.file.allow",
    GIT_CONFIG_VALUE_1: "always",
  };
  const stand = (name, script) => {
    writeFileSync(join(dir, "bin", name), `#!${process.execPath}\n${script}`);
    chmodSync(join(dir, "bin", name), 0o755);
  };
  const call = 'const { appendFileSync, readFileSync } = require("node:fs"); const args = process.argv.slice(2);\n';
  mkdirSync(join(dir, "bin"));
  stand("wrangler", `${call}
    const input = args[0] === "secret" ? { input: JSON.parse(readFileSync(0, "utf8")) } : {};
    appendFileSync(process.env.CALLS, JSON.stringify({ wrangler: args.join(" "), ...input }) + "\\n");
    if (args[0] === process.env.FAILS) process.exit(3);`);
  stand("npm", `${call}
    const { cpSync } = require("node:fs");
    appendFileSync(process.env.CALLS, JSON.stringify({ npm: args.join(" ") }) + "\\n");
    cpSync(${JSON.stringify(join(dir, "bin", "wrangler"))}, "node_modules/wrangler/bin/wrangler.js");`);

  const code = join(dir, "github/KameowLLC/kameow-ledger");
  for (const path of ["deploy", "wrangler.jsonc", ".gitignore"]) cpSync(HERE + path, join(code, path), { recursive: true });
  done("git init -qb main && git add -A && git commit -qm 'feat: first version'", { cwd: code });
  done("git init -qb main --bare github/me/ledger-private.git", { cwd: dir });

  // docs/deployment.md, Deploy
  done("git init -qb main ledger-private", { cwd: dir });
  done("git submodule --quiet add https://github.com/KameowLLC/kameow-ledger app && cp -r app/deploy/template/. .");
  writeFileSync(join(ledger, "wrangler.jsonc"), filledIn);
  done("git add -A && git commit -qm Settings && git remote add origin https://github.com/me/ledger-private.git && git push -qu origin main");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const version = (of = "app") => done("git log -1 --format='%h %s'", { cwd: join(ledger, of) });
const deployed = (name) => [
  { npm: "ci --no-audit --no-fund" },
  { wrangler: `d1 migrations apply DB --remote --env ${name} --config wrangler.deploy.json` },
  { wrangler: `deploy --message ${version()} --env ${name} --config wrangler.deploy.json` },
];

test("staging is deployed from a fresh clone, as Cloudflare does it", () => {
  done("git clone -q --depth 1 https://github.com/me/ledger-private.git build", { cwd: dir });
  const build = join(dir, "build");
  assert.match(done("./deploy.sh staging", { cwd: build }), /^Version: \w+ feat: first version/);
  assert.deepEqual(calls(), deployed("staging"));
  assert.deepEqual(JSON.parse(readFileSync(join(build, "app/wrangler.deploy.json"), "utf8")), merge(base, parse(filledIn)));
  assert.equal(done("git status --short && git -C app status --short", { cwd: build }), "");
});

test("keys go to the Worker, without the empty ones and without being shown", () => {
  writeFileSync(
    join(ledger, ".secrets.staging"),
    `# mine\nMERCURY_API_TOKEN=secret-token:made_up\nANTHROPIC_API_KEY=\nSTRIPE_ACCOUNTS='[{"name":"Stripe","key":"rk_test_made_up"}]'\n`,
  );
  const output = done("./deploy.sh staging");
  assert.deepEqual(calls(), [
    ...deployed("staging"),
    {
      wrangler: "secret bulk --env staging --config wrangler.deploy.json",
      input: { MERCURY_API_TOKEN: "secret-token:made_up", STRIPE_ACCOUNTS: '[{"name":"Stripe","key":"rk_test_made_up"}]' },
    },
  ]);
  assert.match(output, /The Worker now has MERCURY_API_TOKEN, STRIPE_ACCOUNTS\. Delete \.secrets\.staging\.$/);
  assert.doesNotMatch(output, /made_up/);
  assert.equal(done("git status --short"), "");
});

test("a failed step stops the deployment", () => {
  const { status } = sh("./deploy.sh staging", { FAILS: "d1" });
  assert.equal(status, 3);
  assert.deepEqual(calls(), deployed("staging").slice(0, 2));
});

test("nothing runs while a setting is missing or wrong", () => {
  const refused = (settings, message) => {
    writeFileSync(join(ledger, "wrangler.jsonc"), settings);
    const { status, output } = sh("./deploy.sh staging");
    assert.deepEqual([status, calls()], [1, []]);
    assert.match(output, message);
  };
  refused(template, /The staging settings still have an example value: ledger-staging\.example\.com/);
  refused(filledIn.replace('"BUCKET"', '"BUKET"'), /r2_buckets: app\/wrangler\.jsonc has no binding BUKET/);
  refused(filledIn.replace("{", ""), /Not deployed\. wrangler\.jsonc: /);
  rmSync(join(ledger, "wrangler.jsonc"));
  assert.match(sh("./deploy.sh staging").output, /wrangler\.jsonc is missing/);
  assert.match(sh("./deploy.sh").output, /usage/);
  assert.deepEqual(calls(), []);
});

test("production is deployed after a yes", () => {
  for (const input of ["n\n", "\n", ""]) {
    assert.equal(sh("./deploy.sh production", { input }).status, 1);
    assert.deepEqual(calls(), []);
  }
  done("./deploy.sh production", { input: "y\n" });
  assert.deepEqual(calls(), deployed(""));
});

test("production gets only what main has on GitHub", () => {
  const refused = () => {
    const { status, output } = sh("./deploy.sh production", { input: "y\n" });
    assert.deepEqual([status, calls()], [1, []]);
    assert.match(output, /Production gets what main has on GitHub/);
  };
  writeFileSync(join(ledger, "wrangler.jsonc"), filledIn.replace("ledger-backups", "other-backups"));
  refused(); // changed
  done("git commit -qam 'Another bucket'");
  refused(); // not pushed
  done("git push -q && git reset -q --hard HEAD~1");
  refused(); // not pulled
  done("git pull -q && ./deploy.sh production", { input: "y\n" });
});

test("follow.yml moves app/ to a newer version that passed, and staging gets it", () => {
  const code = join(dir, "github/KameowLLC/kameow-ledger");
  const job = readFileSync(join(ledger, ".github/workflows/follow.yml"), "utf8").split("run: |\n")[1].replaceAll(/^ {10}/gm, "");
  writeFileSync(
    join(dir, "bin/gh"),
    `#!/bin/bash
    case "$*" in
      "auth setup-git") ;;
      "api repos/KameowLLC/kameow-ledger/actions/workflows/ci.yml/runs?branch=main&event=push&status=success"*) echo "$PASSED" ;;
      "api repos/KameowLLC/kameow-ledger/compare/"*...*) [ "$PASSED" = "$OLD" ] && echo identical || echo "$STATUS" ;;
      *) echo "unexpected: gh $*" >&2; exit 1 ;;
    esac`,
  );
  chmodSync(join(dir, "bin/gh"), 0o755);
  const OLD = done("git rev-parse HEAD", { cwd: code });
  done("git commit -q --allow-empty -m 'fix: something'", { cwd: code });
  const PASSED = done("git rev-parse HEAD", { cwd: code });
  const follow = (state) => {
    rmSync(join(dir, "runner"), { recursive: true, force: true });
    mkdirSync(join(dir, "runner"));
    return done(job, { cwd: join(dir, "runner"), GITHUB_REPOSITORY: "me/ledger-private", OLD, ...state });
  };

  assert.match(follow({ PASSED: OLD }), /stays at/); // the newer one is still being checked
  assert.match(follow({ PASSED, STATUS: "behind" }), /stays at/); // app/ was put on a later one by hand
  assert.match(follow({ PASSED, STATUS: "ahead" }), /moved from/);

  done("git pull -q && ./deploy.sh staging");
  assert.equal(version(), `${PASSED.slice(0, 7)} fix: something`);
  assert.deepEqual(calls(), deployed("staging"));
});
