# 6. A closed month's archive files are stored in R2

Date: 2026-12-09 · Status: accepted (the owner's decision)

## Context

The original plan asked for a monthly report snapshot and for a monthly and a yearly archive. The system built the
archive as the archive email (關帳封存信, `src/archive-email.ts`): when a month is closed, an email carries the month's
transactions and profit and loss as CSV files, and December adds the year's transactions, profit and loss and owner
dealings (Form 5472). The files lived only in the mailbox. With no email set up, closing a month left nothing behind.

Reports are computed live from the transactions. A closed month cannot change (a check in `src/ledger/write.ts` and a
database trigger) unless it is unlocked, so a report of a closed month is the same today as on the day it was closed.

## Decision

When a month is closed, the same CSV files the archive email attaches are written to R2 under `archives/YYYY-MM/`,
whether or not email is set up. These files are the month's snapshot; no separate report snapshot is stored.

- The files are the archive email's attachments, taken from the same builder (`buildArchiveMail`), so the stored copy
  and the emailed copy cannot drift apart.
- A month that is unlocked and closed again overwrites its files: the latest close wins. Unlocking does not delete them.
  A month always gets the same file names, so nothing from an earlier close is left behind.
- December's folder also holds the year's files. When another month of the same year is closed after December is
  closed, December's folder is written again, so the year's files follow the latest close of any month of that year.
- Writing to R2 is a job of its own (`archive_files`, 關帳封存檔), run after the lock and before the archive email. A
  failure does not undo the close. A month whose folder could not be written gets an `archive_not_stored` warning
  whose ref is that month and whose message names it; it stays open until a later store of that same month succeeds.
  The job's run is recorded in `sync_runs` with the number of months that failed. A thrown error was not used: the job's
  `job_failed` alert would be resolved by the next month's successful store and could not say which month failed.
  To store the files again, the owner unlocks the month and closes it again.
- 2026-12-24: the `archive_not_stored` 警示 is opened in the same batch that closes the month (and for December when its
  folder is written again too), and ended when the files are stored. It used to be written when storing failed, so a
  request that ended right after the lock left neither the files nor the 警示. 關帳 sent again while it is open, as when
  no answer came and the owner presses the button again, stores the files and sends the email, once the 警示 is a minute
  old: before that, the first request is the one still storing them (關帳 pressed twice). A page that shows the month as
  closed still has no button for it.
- The archive holds every 交易 of its month or year. The limit on an export from a page does not apply: there is no
  shorter period to ask for instead.
- The site has no page or link for the stored files. The owner downloads them from R2 in the Cloudflare dashboard, or
  exports the same CSV formats from the reports and transactions pages.

## Consequences

- Closing a month writes two to seven small files to the bucket the deployment already binds as `BUCKET`. Staging and
  production keep separate buckets.
- `archives/` must not get a bucket lock or a lifecycle rule: a re-close overwrites, and the files are kept for good.
- There is no retry button. A failed write is rare and is retried by unlocking and closing again, which also sends the
  archive email again when it is turned on.
