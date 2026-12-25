// Goes through docs/deployment.md, from an empty folder to a deployment. git is the real one; npm, wrangler, gh and
// GitHub are stand-ins, so nothing leaves this machine.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { exampleLeft, merge, parse } from "./deploy.mjs";

const HERE = fileURLToPath(new URL("../", import.meta.url));
const base = parse(readFileSync(`${HERE}wrangler.jsonc`, "utf8"));
const template = readFileSync(`${HERE}deploy/template/wrangler.jsonc`, "utf8");
const ID = "11111111-2222-3333-4444-555555555555";
const OTHER_ID = "99999999-8888-7777-6666-555555555555";
const STAGING_ID = "66666666-7777-8888-9999-000000000000";
const filledIn = template
  .replace("REPLACE_WITH_D1_DATABASE_ID", ID)
  .replace("REPLACE_WITH_STAGING_D1_DATABASE_ID", STAGING_ID)
  .replaceAll("example.com", "books.test")
  .replaceAll("yourteam", "myteam");

const TARGETS = ["production", "staging"];
/** What wrangler gets for `target` when the private file states `own` for it */
const settings = (target, own) => {
  const { env, ...production } = merge(base, target === "staging" ? { env: { staging: own } } : own);
  return target === "staging" ? env.staging : production;
};

test("the settings are read with comments, trailing commas and slashes in strings", () => {
  const text = '// a "comment"\n{ "url": "https://books.test/a", /* and\nanother */ "list": [1, 2,], "quote": "\\"//", }';
  assert.deepEqual(parse(text), { url: "https://books.test/a", list: [1, 2], quote: '"//' });
});

test("a setting takes the place of the one in the code; everything else stays", () => {
  const own = {
    triggers: { crons: ["0 9 * * *"] },
    workflows: [{ binding: "COMMAND", name: "books-command" }],
    vars: { CF_ACCOUNT_ID: "books-account" },
    env: { staging: { send_email: [], vars: { AI_MODEL: "other" } } },
  };
  const unchanged = merge(base, {});
  const { staging } = unchanged.env;
  assert.deepEqual(merge(base, own), {
    ...unchanged,
    triggers: own.triggers,
    workflows: base.workflows.map((w) => (w.binding === "COMMAND" ? { ...w, name: "books-command" } : w)),
    vars: { ...unchanged.vars, CF_ACCOUNT_ID: "books-account" },
    env: { staging: { ...staging, send_email: [], vars: { ...staging.vars, AI_MODEL: "other" } } },
  });
});

test("a binding the code does not have is refused", () => {
  assert.throws(() => merge(base, { env: { staging: { r2_buckets: [{ binding: "BUKET" }] } } }), {
    message: "env.staging.r2_buckets: app/wrangler.jsonc has no binding BUKET",
  });
});

const own = {
  routes: [{ pattern: "books.test/old/*", zone_name: "books.test" }, { pattern: "ledger.books.test", custom_domain: true }],
  d1_databases: [{ binding: "DB", database_id: ID }],
};

test("the backup exports the database the Worker uses, and mails link to the site's address: neither is written twice", () => {
  for (const { vars } of [base, base.env.staging, parse(template), parse(template).env.staging])
    assert.deepEqual([vars.D1_DATABASE_ID, vars.SITE_URL], [undefined, undefined]);
  for (const target of TARGETS) {
    const { vars } = settings(target, own);
    assert.deepEqual([vars.D1_DATABASE_ID, vars.SITE_URL], [ID, "https://ledger.books.test"]);
  }
});

test("a file from before, which states them too, passes while they agree", () => {
  for (const target of TARGETS)
    for (const vars of [{ D1_DATABASE_ID: ID, SITE_URL: "https://ledger.books.test/" }, { D1_DATABASE_ID: "", SITE_URL: "" }])
      assert.deepEqual(settings(target, { ...own, vars }), settings(target, own));
});

test("and is refused when they do not, without showing the IDs", () => {
  for (const target of TARGETS) {
    assert.throws(() => settings(target, { ...own, vars: { D1_DATABASE_ID: OTHER_ID } }), {
      message: `${target}: D1_DATABASE_ID and database_id differ. Check database_id, then delete D1_DATABASE_ID: it is taken from there.`,
    });
    for (const SITE_URL of ["https://old.test", "https://books.test/ledger.books.test", "ledger.books.test"])
      assert.throws(() => settings(target, { ...own, vars: { SITE_URL } }), {
        message: `${target}: SITE_URL and routes differ. Check routes, then delete SITE_URL: it is taken from there.`,
      });
  }
});

test("with several custom domains, SITE_URL says which of them mails link to; without it, the first", () => {
  const routes = [...own.routes, { pattern: "Books.test", custom_domain: true }];
  for (const target of TARGETS) {
    const url = (vars) => settings(target, { ...own, routes, vars }).vars.SITE_URL;
    assert.equal(url({}), "https://ledger.books.test");
    assert.equal(url({ SITE_URL: "https://books.test/" }), "https://books.test");
    assert.throws(() => url({ SITE_URL: "https://old.test" }), /SITE_URL and routes differ/);
  }
});

test("a site without a custom domain states its own address, and has to when it sends mail", () => {
  const SITE_URL = "https://books.test/ledger";
  const STATUS_EMAIL_FROM = "ledger@books.test";
  for (const target of TARGETS)
    for (const routes of [["books.test/ledger/*"], []]) {
      const vars = (own) => settings(target, { routes, vars: own }).vars;
      assert.equal(vars({ SITE_URL, STATUS_EMAIL_FROM }).SITE_URL, SITE_URL);
      // The sender here is an example for running it on this computer, not one of the installation's
      assert.deepEqual([vars({}).STATUS_EMAIL_FROM, vars({}).SITE_URL], ["", undefined]);
      for (const wrong of ["books.test/ledger", "http://books.test/ledger", "https://"])
        assert.throws(() => vars({ SITE_URL: wrong }), { message: `${target}: SITE_URL has to be a whole address, with https:// in front.` });
      assert.equal(vars({ STATUS_EMAIL_FROM: "" }).SITE_URL, undefined);
      assert.throws(() => vars({ STATUS_EMAIL_FROM }), {
        message: `${target}: mails link to the site, and routes has no custom domain to take its address from. Give it in vars, as SITE_URL.`,
      });
    }
});

test("staging has nothing of production's: it would sync the sandbox into the books, or take its place", () => {
  const { env, ...production } = merge(base, parse(filledIn));
  const share = (own) => merge(base, over(parse(filledIn), { env: { staging: own } }));
  const over = (of, own) => (own?.constructor === Object ? { ...of, ...Object.fromEntries(Object.entries(own).map(([k, v]) => [k, over(of?.[k], v)])) } : own);
  for (const [what, own] of Object.entries({
    name: { name: production.name },
    "d1_databases.database_id": { d1_databases: [{ binding: "DB", database_id: ID }] },
    "r2_buckets.bucket_name": { r2_buckets: production.r2_buckets },
    "workflows.name": { workflows: [{ binding: "SYNC", name: production.workflows[0].name }] },
  }))
    assert.throws(() => share(own), { message: `staging: ${what} is production's. Give staging its own.` });
  assert.ok(env.staging);
});

test("nor does it answer at an address of production's, however the two write it", () => {
  const domain = (pattern) => ({ pattern, custom_domain: true });
  const SITE_URL = "https://books.test/ledger";
  const both = (production, staging) => merge(base, { ...production, env: { staging } });
  const taken = { message: "staging: routes takes requests of production's. Give staging an address of its own." };
  for (const [production, staging] of [
    [domain("ledger.books.test"), "ledger.books.test/*"],
    [domain("ledger.books.test"), { pattern: "ledger.books.test/staging/*", zone_name: "books.test" }],
    [domain("ledger.books.test"), "*books.test/*"],
    [domain("ledger.books.test"), "https://*.books.test/*"],
    [domain("ledger.books.test"), domain("Ledger.Books.test")],
    ["ledger.books.test/*", domain("ledger.books.test")],
    ["*.books.test/*", domain("ledger-staging.books.test")],
    ["books.test/ledger/*", "books.test/ledger/staging/*"],
  ])
    assert.throws(() => both({ routes: [production] }, { routes: [staging] }), taken, JSON.stringify([production, staging]));
  for (const [production, staging] of [
    [domain("ledger.books.test"), domain("ledger-staging.books.test")],
    [domain("ledger.books.test"), "books.test/*"],
    [domain("books.test"), "*.books.test/*"],
    ["books.test/ledger/*", "books.test/staging/*"],
  ])
    both({ routes: [production] }, { routes: [staging] });

  // Without a custom domain each says where its mails link to
  const at = (path, SITE_URL) => ({ routes: [`books.test/${path}/*`], vars: { SITE_URL } });
  both(at("ledger", SITE_URL), at("staging", "https://books.test/staging"));
  const linked = { message: "staging: vars.SITE_URL is production's. Give staging its own." };
  for (const same of [`${SITE_URL}/`, "https://Books.test/ledger", "https://books.test:443/ledger", `${SITE_URL}/?`, `${SITE_URL}/reports`])
    assert.throws(() => both(at("ledger", SITE_URL), at("staging", same)), linked, same);
  // Production's is one of its domains, or nothing but its SITE_URL
  const only = (SITE_URL) => ({ routes: [], vars: { SITE_URL } });
  assert.throws(() => both({ routes: [domain("ledger.books.test")] }, only("https://ledger.books.test/reports")), linked);
  assert.throws(() => both(only("https://books.workers.test"), only("https://books.workers.test/#")), linked);
  both(only("https://books.workers.test"), only("https://books-staging.workers.test"));
});

test("a renamed Worker gets Workflows of its own: two installations in one account must not share one", () => {
  for (const target of TARGETS) {
    const names = (own) => settings(target, own).workflows.map((w) => w.name);
    assert.deepEqual(names({}), (target === "staging" ? base.env.staging : base).workflows.map((w) => w.name));
    assert.deepEqual(names({ name: "books" }), ["books-sync", "books-command"]);
    // A name the file gives stays, also the one the Worker had before
    const [before] = names({});
    assert.deepEqual(names({ name: "books", workflows: [{ binding: "SYNC", name: before }] }), [before, "books-command"]);
  }
});

test("the mail binding is there when STATUS_EMAIL_FROM is set, unless the file gives its own", () => {
  for (const target of TARGETS) {
    const binding = (own) => settings(target, own).send_email;
    assert.deepEqual(binding({ vars: { STATUS_EMAIL_FROM: "ledger@books.test" } }), [{ name: "EMAIL" }]);
    assert.deepEqual(binding({ vars: { STATUS_EMAIL_FROM: "" } }), []);
    // The file's own, such as one that can only send to the owner
    const send_email = [{ name: "EMAIL", destination_address: "me@books.test" }];
    assert.deepEqual(binding({ send_email, vars: { STATUS_EMAIL_FROM: "ledger@books.test" } }), send_email);
    assert.deepEqual(binding({ send_email: [], vars: { STATUS_EMAIL_FROM: "ledger@books.test" } }), []);
  }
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

test("git ignores every file that can hold a key or the ledger", () => {
  for (const name of [".env", ".env.local", ".dev.vars", ".dev.vars.staging", ".secrets.production", "backup.sql", "2026-03-20.sql.gz"])
    writeFileSync(join(ledger, name), "KEY=made_up\n");
  assert.equal(done("git status --short"), "");
});

test("a failed step stops the deployment", () => {
  const { status } = sh("./deploy.sh staging", { FAILS: "d1" });
  assert.equal(status, 3);
  assert.deepEqual(calls(), deployed("staging").slice(0, 2));
});

test("nothing runs while a setting is missing or wrong", () => {
  const refused = (text, message) => {
    writeFileSync(join(ledger, "wrangler.jsonc"), text);
    const { status, output } = sh("./deploy.sh staging");
    assert.deepEqual([status, calls()], [1, []]);
    assert.match(output, message);
    assert.doesNotMatch(output, new RegExp(`${ID}|${OTHER_ID}`));
  };
  refused(template, /The staging settings still have an example value: ledger-staging\.example\.com/);
  refused(filledIn.replace('"BUCKET"', '"BUKET"'), /r2_buckets: app\/wrangler\.jsonc has no binding BUKET/);
  // A copy of production's
  refused(filledIn.replace(STAGING_ID, ID), /Not deployed\. wrangler\.jsonc: staging: d1_databases\.database_id is production's\./);
  // After a restore into a new database, in a file from before
  refused(filledIn.replace('"vars": {', `"vars": { "D1_DATABASE_ID": "${OTHER_ID}",`), /Not deployed\. wrangler\.jsonc: production: D1_DATABASE_ID and database_id differ\./);
  // A file cut short
  refused(filledIn.slice(0, filledIn.lastIndexOf("}")), /Not deployed\. wrangler\.jsonc: /);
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

test("nor a change this computer's git was told not to see", () => {
  const code = "app/deploy/template/deploy.sh";
  const settings = "wrangler.jsonc";
  for (const [hidden, file, message] of [
    ["", code, /Production gets what main has on GitHub/],
    ["git config --global diff.ignoreSubmodules all", code, /Production gets what main has on GitHub/],
    ["git config submodule.app.ignore dirty", code, /Production gets what main has on GitHub/],
    ["git -C app update-index --assume-unchanged deploy/template/deploy.sh", code, /git was told not to look at app\/deploy\/template\/deploy\.sh/],
    ["git -C app update-index --skip-worktree deploy/template/deploy.sh", code, /git was told not to look at app\/deploy\/template\/deploy\.sh/],
    ["git update-index --assume-unchanged wrangler.jsonc", settings, /git was told not to look at wrangler\.jsonc/],
  ]) {
    const before = readFileSync(join(ledger, file), "utf8");
    appendFileSync(join(ledger, file), "\n");
    const { status, output } = sh(`${hidden}\n./deploy.sh production`, { input: "y\n", GIT_CONFIG_GLOBAL: join(dir, "gitconfig") });
    assert.deepEqual([status, calls()], [1, []], hidden);
    assert.match(output, message, hidden);
    writeFileSync(join(ledger, file), before);
    done("rm -f $PWD/../gitconfig; git config --unset submodule.app.ignore || true; git update-index --no-assume-unchanged wrangler.jsonc; for undo in assume-unchanged skip-worktree; do git -C app update-index --no-$undo deploy/template/deploy.sh; done");
  }
  done("./deploy.sh production", { input: "y\n" });
});

test("nor a file that is only in app/: wrangler applies every migration it finds there", () => {
  const local = join(ledger, "app/migrations/0099_mine.sql");
  mkdirSync(join(ledger, "app/migrations"), { recursive: true });
  writeFileSync(local, "DROP TABLE transactions;\n");
  // Also when git was told to say nothing of it: for every repository, for this one, or in the folder itself
  for (const hidden of [
    "",
    "git config --global status.showUntrackedFiles no",
    "echo '*.sql' > ../ignored; git config --global core.excludesFile $PWD/../ignored",
    "echo '*.sql' >> $(git -C app rev-parse --git-dir)/info/exclude",
    "echo '*' > app/migrations/.gitignore",
  ]) {
    const { status, output } = sh(`${hidden}\n./deploy.sh production`, { input: "y\n", GIT_CONFIG_GLOBAL: join(dir, "gitconfig") });
    assert.deepEqual([status, calls()], [1, []], hidden);
    assert.match(output, /Not deployed\. app\/ has files that are not in kameow-ledger: migrations\/0099_mine\.sql/);
  }
  // Notes beside app/ go nowhere, what macOS leaves in a folder it showed does no harm, and staging gets the folder as it is
  rmSync(join(ledger, "app/migrations"), { recursive: true });
  for (const name of ["app/.DS_Store", "app/deploy/.DS_Store", "notes.txt"]) writeFileSync(join(ledger, name), "mine\n");
  done("./deploy.sh production", { input: "y\n" });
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
