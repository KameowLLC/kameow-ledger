# Security

kameow-ledger holds a company's books, so please treat security reports seriously and privately.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting for this repository
(Security tab → "Report a vulnerability"). Please do not open a public issue
for anything that lets someone read or change a ledger without authorization.

## Deployment expectations

- Put the whole hostname behind Cloudflare Access, with a policy that allows
  only you. Only the webhook paths get a Bypass; they check their sender's
  signature instead.
- Set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`: the Worker verifies the Access
  token itself, and answers 403 to everything until both are set.
- Never set `DEV_NO_AUTH` on a deployed Worker. It works on localhost only.
- Keep your hostnames and IDs in a private repository, as
  [Deployment](../docs/deployment.md) describes.
- Use a read-only Mercury token and restricted, read-only Stripe keys
  (`rk_…`), and keep them as Worker secrets, never in a repository.
- Give staging its own database, bucket and secrets: with `follow.yml`, new
  versions reach it by themselves.
- Protect the mailbox that receives the weekly backup: the attachment is the
  whole database. The mail can be turned off in the settings.
