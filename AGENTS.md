# kameow-ledger agent guide

kameow-ledger is a bookkeeping system for a foreign-owned, single-member US LLC.
Transactions arrive from Mercury (bank accounts, credit card, Treasury) and,
when configured, Stripe; they are classified (fixed mapping → rules → AI → final
check), confirmed by the owner, closed month by month, and reported for Form
5472 and the year's profit and loss. It has one user, the owner, and it holds a
company's whole books, so every change is a ledger-integrity and a security
change until proven otherwise.

TypeScript on Cloudflare Workers: Hono with server-rendered JSX and htmx, D1
(data), R2 (backups, receipts), Workflows (background sync and AI answers),
Cloudflare Access (sign-in), the Anthropic SDK.

## Layout

Domain terms are defined in [docs/GLOSSARY.md](docs/GLOSSARY.md); decisions are
in [docs/adr/](docs/adr). Read both before restructuring anything.

- `src/index.ts` — the Worker's entry point: the site, the daily schedule, the
  two Workflows.
- `src/app.tsx` — middleware (security headers, sign-in, Origin check), error
  handler, then the webhooks and pages.
- `src/auth.ts` — Cloudflare Access JWT verification.
- `src/ledger/` — the core: transactions and every write to them (`write.ts`),
  queries, accounts, closing, reconciliation.
- `src/classify/`, `src/rules.ts` — classification: fixed mapping, AI, final
  check; the rules.
- `src/ai/` — the calls to Claude and OpenAI. `src/ai-view.ts` decides what an
  AI sees.
- `src/sync/` — importing from Mercury and Stripe: what both do alike
  (`import.ts`), and each one's API, with an in-memory version for tests.
- `src/command/` — the AI assistant: conversations, read-only tools, proposals,
  the tool loop.
- `src/pages/` — one module per page: data, view and routes. `src/views/` —
  parts shared by pages; `send.tsx` is the form every write is sent with.
- `src/i18n.ts` — the languages: every text the owner reads goes through it.
  `src/i18n/` has a file for each other language, with every text in it.
- `src/reports/`, `src/backup/`, `src/lib/` — reports and CSV; backups; shared
  helpers.
- `public/` — static files. `htmx.min.js` is vendored: do not edit.
- `migrations/` — the data model.
- `deploy/` — deployment from an installation's private repository, which has
  this one as a submodule: the script, what such a repository starts from
  (`template/`), and their test.
- `test/` — unit tests, run inside the Workers runtime. `e2e/` — Playwright
  tests against the real Worker.
- `docs/` — user guides, `GLOSSARY.md`, `CHANGELOG.md`, `README.zh-TW.md`,
  `ai-guide.md` (the AI assistant's system prompt) and `adr/` (decisions).
- `issues/` — tracked problems (see [Issues](#issues)).

## Build and test

Requires Node 22, 22.18 or later: one test reads TypeScript with Node alone.

```sh
npm install
cp .dev.vars.example .dev.vars   # DEV_NO_AUTH=1: skips sign-in, on localhost only
npm run db:migrate:local
npm run dev

make check    # oxlint, typecheck, unit tests, npm audit
make e2e      # Playwright, on an empty local database (port 8788)
make hooks    # once per clone: the gitleaks pre-commit scan (gitleaks must be installed)
```

To run against the Mercury sandbox, put `MERCURY_API_TOKEN=…` and
`DEV_NO_AUTH=1` in `.dev.vars.staging`, then run
`npm run db:migrate:staging:local` and `npm run dev:sandbox`.

The AI is replaced by a fake in tests (`withAi` in `test/helpers.ts`); no test
calls Claude, OpenAI, Mercury or Stripe.

The tests' environment is the production settings of `wrangler.jsonc` and
nothing of your own: `vitest.config.ts` keeps `.dev.vars` and `.env` out. What
a test needs on top of that has a name in `test/env.ts`.

CI (`.github/workflows/ci.yml`) runs `make check`, `make e2e`, the check of the
translations (`node --test test/translations.test.mjs`, also a part of
`make check`) and a scan of the whole history for secrets (gitleaks) on every
pull request, on every push to `main` and once a week.

Dependabot opens one pull request a month for the npm packages and one for the
actions; a new major version gets its own. For a new htmx, also copy
`node_modules/htmx.org/dist/htmx.min.js` to `public/` and put its version in
`third_party/README.md`: `make check` fails until the copy matches. Raise the
gitleaks version in `ci.yml` by hand: Dependabot does not see it.

## Rules

Code and decisions refer to the first eleven by number.

1. **Every write to the ledger goes through `src/ledger/write.ts`.** It holds
   the duplicate check, the closed-month check, the classification result and
   the audit entry. The only columns set elsewhere are `ai_attempts`
   (`src/classify/engine.ts`) and `linked_txn_id` (`src/ledger/reconcile.ts`).
2. **A closed month does not change.** A correction is an adjustment, a pair
   that sums to zero, never an edit. A late transaction is recorded today, with
   its original date in `source_date`.
3. **The AI proposes; the owner confirms.** The AI assistant's tools
   (`src/command/tools.ts`, `src/command/proposals.ts`) read, or store a
   proposal. Only the confirm route writes it, with the checks the pages run.
4. **Every route is behind `verifyAccess`**, except the webhooks, which check
   their sender's signature. Every request that is not GET or HEAD must carry
   the site's own `Origin`. `DEV_NO_AUTH` works on localhost only.
5. **Money is integer cents** (`amount_cents`). No floating-point arithmetic on
   amounts.
6. **SQL values are bound** (`?` and `.bind()`). Only constants written in the
   code may be interpolated.
7. **Text from outside is escaped**, through JSX or `src/lib/markdown.ts`: bank
   data, AI answers, uploaded files, form input. `raw()` is used only on that
   renderer's output.
8. **Migrations are append-only.** Never edit one that has been applied; add the
   next numbered file.
9. **Account numbers are not sent to the AI.** What is sent is exactly what
   [Usage](docs/usage.md#what-is-sent-to-the-ai) lists; change both together.
10. **No real financial data, no secrets and no installation's settings in the
    repository.** Tests, logs and screenshots use made-up payees and amounts,
    and `example.com`. Hostnames and IDs go in the installation's private
    repository; `wrangler.jsonc` here has examples, and
    `deploy/template/wrangler.jsonc` asks for each of them.
11. **Production is deployed by hand**, after the change was seen on staging and
    with the owner's explicit OK. Nothing is deployed from this repository
    ([ADR 12](docs/adr/0012-settings-in-a-private-repository.md)), but staging
    follows it: what is merged to `main` and passes CI is there within the hour.

Also:

- Keep these protections intact, and add a test whenever you touch them: the
  Access JWT check, the `Origin` check, webhook signatures, replay handling and
  the caps on unprocessed deliveries, upload type and size limits, the limits on
  one AI answer, the Content-Security-Policy, and mail going only to the owner's
  address.
- Never write a token, key or secret to a log, an error message or the database.
  Log a caught error with `forLog` (`src/lib/errors.ts`), not its message, which
  can name a payee and an amount.
- Text the owner reads is written in Traditional Chinese, through `src/i18n.ts`
  (`say`, `msg`, `rich`), with its translation in every file of `src/i18n/` in the
  same commit ([ADR 14](docs/adr/0014-languages.md),
  [ADR 15](docs/adr/0015-nine-languages.md)). The top of each file says how that
  language is written here; a term keeps the word the file has for it.
  `test/translations.test.mjs` finds a value, a name, a character or a mark that
  is not right, and `e2e/languages.e2e.ts` words that have no room, but neither
  finds a wrong meaning: read a new translation on its page.
- Everything else is in English: docs, commits, issues and new code comments.
  Translate existing Chinese comments when you substantially edit the code around
  them.
- `docs/ai-guide.md` is compiled into the Worker as the AI assistant's system
  prompt, so it is product text. Update it when a page is added or changes
  purpose.
- A bug starts with a failing test that reproduces it. A change visible on a
  page gets a test in `e2e/`.
- A form's field is described once, beside the rule it states (`textField`,
  `numberField` and the others in `src/lib/form.ts`): the page's control, the
  server's check, the refusal and the AI tool's schema take its name and its
  limits from there.
- A form that writes is a `Send` (`src/views/send.tsx`). Its route answers a
  redirect or the part of the page that changed, or throws a `LedgerError`; what
  the owner sees while it is sent, when it is refused and when no answer comes is
  that module's, and never handled on a page. A form that decides on something
  the page shows, such as an amount, sends that along (`shown`). Its route passes
  it on as `decidedOn`, and `commitChange` (`src/lib/audit.ts`) refuses the write
  once it has changed.
- A code the database stores (a status, a 類型) is never shown as it is stored:
  `src/labels.ts` has its words.
- No front-end build step. New dependencies need a strong reason.
- Add a line to `docs/CHANGELOG.md` under *Unreleased* for every user-visible
  change. When a change affects setup or behavior, update `docs/` and both
  READMEs (`README.md`, `docs/README.zh-TW.md`).

## Issues

Problems are tracked as files, not only on GitHub:

- `issues/things-that-do-not-work/` — open problems.
- `issues/things-that-now-work/` — fixed problems; move the file here with
  `git mv` in the commit that fixes it.

File names are `<UTC timestamp>-<area>-<slug>.md`. The format is described in
[`issues/README.md`](issues/README.md).
