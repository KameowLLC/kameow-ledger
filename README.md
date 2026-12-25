# kameow-ledger

kameow-ledger is a bookkeeping system for a foreign-owned, single-member US LLC.
It pulls transactions from [Mercury](https://mercury.com) (and optionally
Stripe), suggests a category for each, lets you confirm them, closes the books
month by month, and gives you the figures for **Form 5472** and the year's
profit and loss. It runs on your own Cloudflare account.

<p align="center">
  <img src="docs/screenshot.png" alt="kameow-ledger: the overview page, with made-up data" width="800">
</p>

It is built for **one company and one user**. Every page can be read in **nine
languages**: English, 繁體中文, 简体中文, 日本語, 한국어, Español, Português (Brasil),
Français and Deutsch. It helps you keep books and hand figures to your
accountant; it is not tax or accounting advice.

## Features

- **Transactions come in by themselves.** Mercury bank accounts, credit card and
  Treasury, and Stripe accounts (gross amount and fee recorded separately),
  every day, on demand, or within seconds by webhook.
- **AI suggests, you confirm.** A fixed mapping and your own rules go first;
  Claude or OpenAI suggests the rest. Nothing the AI files is final until you
  confirm it.
- **Closed months stay closed.** Database triggers refuse changes to a closed
  month; a correction is an adjustment that sums to zero.
- **Reconciliation.** A month closes only when every account agrees with the
  balance the bank reports.
- **Reports.** Profit and loss and owner transactions (Form 5472) for any
  period, with CSV export.
- **Ask your books.** A chat page answers questions with read-only tools and
  turns an invoice into a proposal that you confirm.
- **Reminders.** Form 5472, the Wyoming annual report, renewals, and a list of
  subscriptions worked out from the transactions.
- **Receipts, backups and mail.** Receipts and a daily database backup in R2;
  optional status, reminder, month-close and weekly backup mails.

## Quick start

### Try it locally

Requires Node 22. No account or API key is needed; the database starts empty.

```sh
npm install
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev                      # http://localhost:8787
```

`.dev.vars` turns sign-in off, which works on localhost only.

### Deploy

You need a Cloudflare account on the Workers paid plan with your own domain, a
read-only Mercury API token and an Anthropic (or OpenAI) API key.

Your settings go in a small **private repository** of your own, which has this
one as a git submodule:

```
ledger-private/
├── app/               # this repository, at the version you run
├── wrangler.jsonc     # your hostnames and IDs
└── deploy.sh          # ./deploy.sh staging | production
```

- Your hostnames and IDs are not published, and you never edit the code.
- API keys are in neither repository: `deploy.sh` stores them in the Worker.
- To update, move `app/` to a newer version. A scheduled workflow can do that
  for you, so that staging always runs the newest version that passed its
  checks; production is yours to deploy.

[Deployment](docs/deployment.md) sets it up step by step.

What each page and setting does is in [Usage](docs/usage.md).

## Known issues

Problems are tracked as files in [`issues/`](issues): open ones in
[`issues/things-that-do-not-work/`](issues/things-that-do-not-work), fixed ones
in [`issues/things-that-now-work/`](issues/things-that-now-work).

Some assumptions about Mercury's data have only been checked against its
sandbox. They are listed in
[Before your first close](docs/deployment.md#before-your-first-close).

## Building from source

There is no build step: `wrangler` bundles the Worker when it runs or deploys
it.

```sh
make check    # lint, typecheck, unit tests, npm audit
make e2e      # Playwright against the real Worker, on an empty local database
```

## Repository layout

```
.
├── src/               # the Worker: ledger core, classification, sync, AI assistant, pages
├── public/            # static files; htmx.min.js is vendored, do not edit
├── migrations/        # D1 tables and the built-in chart of accounts; append-only
├── deploy/            # the deployment script, and template/ for your private repository
├── test/              # unit tests, run inside the Workers runtime
├── e2e/               # end-to-end tests (Playwright)
├── docs/              # usage, deployment, glossary, changelog; adr/ holds decisions
├── issues/            # tracked problems
├── third_party/       # licenses of bundled code
├── wrangler.jsonc     # Worker configuration; its hostnames and IDs are examples
└── AGENTS.md          # guide for coding agents and maintainers
```

## Security

- **Every page needs a valid Cloudflare Access token**, which the Worker
  verifies itself. Until `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are set, every
  page answers 403.
- **Same-origin writes.** Any request that is not GET or HEAD must carry the
  site's own `Origin`.
- **Webhooks check their sender's signature** within a 300-second window, and
  process each event once.
- **The AI cannot write to the ledger.** Its tools read, or store a proposal
  that waits for you. Account numbers are not sent to it;
  [Usage](docs/usage.md#what-is-sent-to-the-ai) lists every field that is.
- **Backups and mails hold your books.** The weekly backup mail attaches the
  whole database; turn it off in the settings if you do not want a copy in your
  mailbox.

To report a vulnerability, see [SECURITY.md](.github/SECURITY.md).

## Reporting issues and contributing

We don't accept pull requests. The maintainers make every change, working with
AI coding agents and following [AGENTS.md](AGENTS.md). Please open an issue
instead: see [CONTRIBUTING.md](.github/CONTRIBUTING.md).

## License

[MIT](LICENSE). Third-party notices are in [`third_party/`](third_party).

---

繁體中文說明：[docs/README.zh-TW.md](docs/README.zh-TW.md)
