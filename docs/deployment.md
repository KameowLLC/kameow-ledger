# Deployment

kameow-ledger runs on your own Cloudflare account: a Worker, a D1 database, an
R2 bucket and two Workflows. It needs the Workers paid plan; the free plan's CPU
time and D1 query limits are too low.

## Your private repository

This repository has the code and example settings. Your own settings go in a
small private repository, which has this one as a
[git submodule](https://git-scm.com/book/en/v2/Git-Tools-Submodules):

```
ledger-private/
├── app/                           # this repository, at the version you run
├── wrangler.jsonc                 # your hostnames and IDs
├── secrets.example                # the API keys you can set
├── deploy.sh                      # ./deploy.sh staging | production
└── .github/workflows/follow.yml   # moves app/ to each new version
```

- **Settings.** `wrangler.jsonc` has only the values that differ from
  `app/wrangler.jsonc`; `deploy.sh` merges the two. You never edit a file in
  `app/`, so an update cannot conflict with your settings.
- **Version.** `app/` points to one commit of this repository. What you run
  changes only when that pointer moves, and every move is a commit.
- **API keys** are in neither repository. `deploy.sh` stores them in the Worker,
  which keeps them when you deploy again.

## Deploy

You need git and Node 22 or later. After step 1, run every command on this page
in your private repository.

1. Create an empty private repository on GitHub. Then, on your computer:

   ```sh
   git init -b main ledger-private
   cd ledger-private
   git submodule add https://github.com/KameowLLC/kameow-ledger app
   cp -r app/deploy/template/. .
   ```

2. Create the database and the bucket. Answer **n** when wrangler offers to add
   them to your configuration; they are already in it.

   ```sh
   npx wrangler d1 create ledger
   npx wrangler r2 bucket create ledger-backups
   ```

3. In your `wrangler.jsonc`, set:

   | Setting | Value |
   | --- | --- |
   | `routes` | Your hostname. Its domain must be in the same Cloudflare account |
   | `database_id` | The ID `d1 create` printed |
   | `CF_ACCOUNT_ID` | Your Cloudflare account ID |
   | `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | See [Sign-in](#sign-in) |

   You can set any other value of `app/wrangler.jsonc` as well, such as
   `AI_MODEL` under `vars`. You never set a value twice: mails link to the
   hostname in `routes`, the daily backup exports the database in
   `database_id`, and the Workflows are named after the Worker's `name`.

4. Copy `secrets.example` to `.secrets.production` and fill in the keys. git
   ignores the copy.
5. Save your settings on GitHub:

   ```sh
   git add -A
   git commit -m "Settings"
   git remote add origin https://github.com/<you>/ledger-private
   git push -u origin main
   ```

6. Run `./deploy.sh production`. It creates the tables, deploys the Worker and
   stores the keys. Then delete `.secrets.production`.
7. Open the site and follow [First steps](usage.md#first-steps).

`deploy.sh` changes nothing while an example value is left. If a later step
fails, fix the cause and run it again.

To change a setting later, edit it, push and deploy again. To change one key,
run `npx wrangler secret put <NAME>`; for staging, add `--env staging`.

Never set `DEV_NO_AUTH` on a deployed Worker.

## Staging

Optional, but recommended: a second Worker with its own database and bucket, fed
by the
[Mercury sandbox](https://docs.mercury.com/docs/using-mercury-sandbox), where you
see each new version before production gets it.

1. Create its database and bucket:

   ```sh
   npx wrangler d1 create ledger-staging
   npx wrangler r2 bucket create ledger-staging-backups
   ```

2. Set the same values under `env.staging`, which inherits nothing from
   production. It needs [sign-in](#sign-in) of its own. `deploy.sh` refuses
   settings in which the two share a database, a bucket or a name, or in which one
   answers at an address of the other's.
3. Copy `secrets.example` to `.secrets.staging` and fill it in: a Mercury token
   made in the sandbox, and Stripe test keys (`rk_test_…`). Staging makes no
   backups unless you give it a `CF_API_TOKEN`.
4. Run `./deploy.sh staging`, then delete `.secrets.staging`.

Cloudflare can deploy it after every push. In the dashboard, open the staging
Worker, go to **Settings → Builds**, connect your private repository, and set:

| Setting | Value |
| --- | --- |
| Git branch | `main` |
| Build command | Empty |
| Deploy command | `./deploy.sh staging` |
| Enable Preview Builds | Off |
| API token | The one Cloudflare creates, with **Account → D1 → Edit** added for the migrations |

## Updates

Once an hour, `follow.yml` asks GitHub for the newest version of this repository
that passed its checks, and moves `app/` to it. With the build above, staging
then has it within minutes. When it looks right there, give it to production:

```sh
git pull
./deploy.sh production
```

Production gets what `main` has on GitHub and nothing else: `deploy.sh` refuses
if your folder differs, if `app/` has a file of its own, also one your git ignores,
or if your git was told not to look at a file. Then it shows the version and asks.

- **Update now**: run the `follow` workflow from the Actions tab.
- **Stay on a version**: disable the `follow` workflow on the Actions tab.
- **Update by hand instead**: delete `follow.yml`, and when you want a new
  version run

  ```sh
  git submodule update --remote app
  git commit -am "Update kameow-ledger"
  git push
  ```

- **Go back**: disable `follow`, run `git -C app checkout <commit>`, commit, push
  and deploy. The database keeps its newer tables. If Reconciliation shows an
  account whose transactions are not all read yet, let that import finish first: an
  older version may not know where it stopped.

GitHub counts at least a minute for every run in a private repository, so once
an hour is about 720 minutes a month. For fewer, change the `cron` line.

## Sign-in

Create a self-hosted Cloudflare Access application for the whole hostname, with
an Allow policy for your own email only. Put the team domain
(`yourteam.cloudflareaccess.com`) and the application's AUD tag in
`ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`, and deploy again.

The Worker verifies the Access token itself. Until both are set, every page
answers 403.

## Storage rules

Set these on the R2 bucket:

| Prefix | Rule |
| --- | --- |
| `backups/daily/` | Bucket lock for 90 days; delete on day 91 |
| `receipts-deleted/` | Bucket lock, 7 years suggested |
| `receipts/` | No lock, or receipts cannot be deleted |
| `archives/` | No lock and no expiry: a month closed again overwrites its files |
| `command-uploads/` | Optional expiry, such as 30 days; the daily run already deletes them |

## Webhooks

Optional. Without them, transactions arrive with the daily sync or when you
press “Sync now”, and the daily sync also fills in anything a webhook missed.

Requests that are not processed (an endpoint check, no secret yet, a wrong
signature) are listed in Activity, at most 50 of each kind a day, both senders
together.

### Mercury

1. Add an Access application for `<hostname>/webhooks/mercury` with a **Bypass**
   policy. This path checks Mercury's signature instead of a sign-in.
2. In Mercury, create a webhook endpoint for
   `https://<hostname>/webhooks/mercury` with the events `transaction.created`
   and `transaction.updated`.
3. Mercury shows the secret once. Store it right away:
   `npx wrangler secret put MERCURY_WEBHOOK_SECRET`

Until the secret is set, requests are answered with 200 and ignored, so
Mercury's endpoint check passes.

### Stripe

First set up [Stripe](#stripe) and let it sync once: events are accepted only for
accounts already in the ledger.

1. Add an Access application for `<hostname>/webhooks/stripe/*` with a **Bypass**
   policy.
2. In Stripe, add an endpoint for
   `https://<hostname>/webhooks/stripe/<acct_… ID>` with the events
   `charge.succeeded`, `refund.created`, `charge.dispute.funds_withdrawn`,
   `charge.dispute.funds_reinstated`, `payout.created` and `payout.failed`.
3. Add the signing secret to that account's entry and set the secret again:
   `[{"name":"Stripe","key":"rk_live_…","webhookSecret":"whsec_…"}]`

Only the event's ID is used. Everything else is read again from Stripe's API.

## Stripe

Optional. Each Stripe account becomes an account in the ledger, synced like a
Mercury one ([ADR 11](adr/0011-stripe-as-an-account.md)).

1. Create a **restricted key** (`rk_…`) with read access to Balance, Balance
   transactions, Charges, PaymentIntents, Checkout Sessions, Invoices, Products,
   Payouts, Disputes, Refunds, Events and Account. Secret keys (`sk_…`) can write
   and are refused.
2. Store the list of accounts, one entry each:

   ```sh
   npx wrangler secret put STRIPE_ACCOUNTS
   # paste: [{"name":"Stripe","key":"rk_live_…"}]
   ```

The next sync imports the account's whole history. Payouts that were already
filed as income are put back in Review, or proposed as an adjustment if their
month is closed. Only US dollars are recorded; a balance in another currency
raises an alert.

Before you take an account out of the list, let Stripe pay out all its money. A
payout made after that is unknown here, so a rule may file its deposit as income
again. One already on its way is still recognised.

## Mail

Optional. See [Usage](usage.md#mail) for what is sent.

1. Turn on Cloudflare Email Service for your domain and verify it.
2. In your `wrangler.jsonc`, set `STATUS_EMAIL_FROM`, the sender. Empty means no
   mail. If `routes` has no custom domain, also set `SITE_URL` under `vars`, the
   address the mails link to.
3. Set the recipient: `npx wrangler secret put STATUS_EMAIL_TO`
4. Deploy, then press “Send a test email” in Settings.

## Restore

- **A recent mistake** (7 or 30 days, by plan):
  `npx wrangler d1 time-travel restore ledger --timestamp=<time>`
- **Older, or the database is gone**: download
  `backups/daily/YYYY-MM-DD.sql.gz` from R2, unpack it with `gunzip`, and import
  it into a new database:

  ```sh
  npx wrangler d1 execute <new database> --remote --file=backup.sql
  ```

  Then put its ID in your `wrangler.jsonc` as `database_id`, and deploy. The
  daily backup follows it.

- **R2 is gone too**: use the attachment of the latest weekly backup mail.
- **A deleted receipt**: Activity shows its path under `receipts-deleted/`.
  Download it and upload it again.

## Logs

`app/wrangler.jsonc` turns on Cloudflare's Workers Logs. They are kept outside
the ledger, so they say little about it: a failed job, webhook or AI answer logs
the kind of error and where in the code it happened, and request URLs are kept
without the query, which holds what a page was filtered by. Read the reason in
Activity, in the alert or in the conversation.

## Before your first close

These assumptions about the services have been checked only against Mercury's
sandbox or made-up answers. Look at them with your real data:

- **Card signs.** Purchases are assumed negative and a balance owed negative. A
  positive purchase stops the sync with an alert and writes nothing.
- **Card payments** are assumed to appear on the card as well as on the bank
  account. If they do not, the card will not reconcile.
- **Treasury signs.** Increases are assumed positive, and each transaction is
  checked against the balance Mercury gives with it.
- **`reversed` transactions** are treated as void. If Mercury records a separate
  reversing transaction instead, the balance will be off by one.
- **The D1 export API** used by the daily backup: check that the first backup
  succeeds.
- **OpenAI**, if you choose it: ask it to categorize one transaction and hold one
  conversation with a file first.

The three sign assumptions are in one place, *Signs* in
`src/sync/mercury-source.ts`.
