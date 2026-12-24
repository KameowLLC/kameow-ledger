# 12. An installation's settings are in a private repository, with this one as a submodule

Date: 2026-12-23 · Status: accepted

## Context

The code is public. An installation also needs hostnames, Cloudflare IDs and API keys, which are not, and a way to take
new versions. `wrangler.jsonc` here can only hold examples, so each installation needs another place for its values. The
owner wants one copy of the code: nothing to keep in step by hand, and no second place where it can be changed.

## Decision

- **A small private repository per installation**, with this repository as the submodule `app/`, a `wrangler.jsonc` with
  the installation's values, `deploy.sh`, and `follow.yml`. `deploy/template/` is what it starts from.
- **The settings hold only what differs.** `deploy/deploy.mjs` merges them over `wrangler.jsonc`, matching bindings by
  name, so a new binding, cron or compatibility date arrives with the version that needs it. A binding the code does not
  have, or an example value nobody replaced, stops the deployment before it changes anything.
  *Note (2026-12-24):* `deploy.mjs` now also fills in what follows from these values, for production and staging alike:
  `D1_DATABASE_ID` from `database_id`, `SITE_URL` from the custom domain in `routes`, the names of the Workflows from
  the Worker's `name`, and the mail binding from `STATUS_EMAIL_FROM`. Written twice, two values can differ and nobody
  notices: after a restore into a new database, the backup went on exporting the old one and reported success. A file
  that still states `D1_DATABASE_ID` or `SITE_URL` is accepted while it agrees; when it does not, it stops the
  deployment. So does a site that sends mail but has neither a custom domain nor `SITE_URL`, and a staging that has
  production's database, bucket, name or Workflow, or whose `routes` take requests of production's (a route goes before
  a custom domain, so `ledger.example.com/*` on staging would answer for the books), or whose `SITE_URL` leads to them.
- **The settings file is a wrangler configuration of its own**, without an entry point. Other wrangler commands
  (`secret put`, `d1 time-travel`, `rollback`) work in the private repository, and a plain `wrangler deploy` there fails
  instead of publishing something.
- **API keys are in neither repository.** They are stored in the Worker, which keeps them from one deployment to the
  next.
- **`follow.yml` moves `app/` forward by itself**, to the newest commit pushed to `main` here whose `ci` run passed. It
  asks for pushes only, because a pull request from a fork can come from a branch that is called `main` too.
- **Production is deployed by hand**, and only what the private repository's `main` has on GitHub.
- **This repository deploys nothing and holds no secret**, so its CI has none to leak to a pull request from a fork.

## Alternatives

- *A private copy of the code with its own `wrangler.jsonc`.* Every update is a merge, and a fix made in one copy is
  missing in the other.
- *Only this repository, connected to Cloudflare, with the settings as a build variable.* No second repository, but the
  settings have no history, and Cloudflare's check on each public commit links to the account ID and the Worker's name.
- *A script that clones this repository when it deploys.* Nothing records which version was deployed, or lets a version
  be tried on staging and then given to production unchanged.

## Consequences

- The private repository's history says which version and which settings ran when.
- `app/` is empty in a fresh clone until `git submodule update --init`; `deploy.sh` runs it.
- What is merged here and passes CI is on the staging of every installation that follows within the hour. Staging has
  sandbox data and keys of its own.
- A hostname or an ID added to `wrangler.jsonc` as an example has to be added to `deploy/template/wrangler.jsonc` too.
  `deploy/deploy.test.mjs` fails until it is.
