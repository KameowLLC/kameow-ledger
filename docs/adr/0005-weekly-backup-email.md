# 5. Mail the week's latest backup to the owner

Date: 2026-12-09 · Status: accepted

## Context

The original plan had a mailed backup (寄信備份). The system only kept the daily backup in R2
(`backups/daily/YYYY-MM-DD.sql.gz`, written by `src/backup/daily.ts`), so losing access to the Cloudflare account
meant losing every copy. Three questions were open: whether the file fits Cloudflare Email Service's size
limit, how often to send it, and whether a mailbox copy of every amount and payee is worth the extra place to protect.

## Decision

The owner decided to mail the backup **once a week**.

- **What**: the newest daily backup made in the current week, as it is in R2 (gzip SQL of the whole database), as an
  attachment named `ledger-backup-YYYY-MM-DD.sql.gz`. The mail's own text holds no ledger data: the backup's date,
  size, SHA-256, R2 key and how to restore.
- **To whom**: only the owner's address, through `ownerMailer` (`STATUS_EMAIL_TO`), the address the status, reminder
  and month-close archive mails use. There is no separate archive address.
- **When**: the week runs Monday to Sunday in the business time zone. The daily schedule tries after the daily backup;
  the mail goes on the first run of the week that finds a backup made that week. That is Monday, unless Monday's
  backup failed; then it is the next day a backup succeeds. If no backup succeeds all week, no mail goes, and the
  backup's own alerts already say so.
- **Once per week**: a run that sent records `week` (the Monday) in `sync_runs`, and the next run of the same week
  stops there, the same way the status mail is kept to once a day. A failed send is not counted, so the next day
  tries again.
- **Too large**: Cloudflare Email Service takes a message of at most 25 MiB, attachments included, and an attachment
  grows by about a third when encoded. A file over `BACKUP_ATTACHMENT_MAX_BYTES` (15 MiB, below the 18 MiB of
  Cloudflare's own example) is not attached; a short note goes instead: which backup, its date and size, and that it
  is in R2.
- **Not set up**: with no mail binding, sender or recipient, the job does nothing and succeeds.
- **Off switch**: a setting (`backup_email`, on by default) on the settings page, like each of the other mails.
- **Failure**: the job `backup_email` in `JOBS`, with a warning alert on failure. The backup itself is in R2, so a
  missed mail is not an error.

## Considered and not done

- **Daily**: seven full copies of the ledger a week in the mailbox, for little gain over weekly.
- **A download link instead of the file**: needs an R2 URL reachable without Cloudflare Access, a new way out of the
  system that the owner's mailbox does not need.
- **Encrypting the attachment**: the system has nowhere to keep a key the owner could still use without the system.

## Consequences

- The owner's mailbox holds a full copy of the ledger, including Mercury's raw transaction data, which can carry a
  counterparty's bank details. `docs/usage.md` says so where it describes the mails, and the mail asks not to forward it.
- If the backup ever grows past 15 MiB, the weekly mail becomes a note and the file has to be fetched from R2.
