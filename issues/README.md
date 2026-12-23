# Issues

Every confirmed problem in kameow-ledger is a Markdown file in this directory.

- [`things-that-do-not-work/`](things-that-do-not-work) holds open problems.
- [`things-that-now-work/`](things-that-now-work) holds fixed problems. The
  commit that fixes a problem moves its file here with `git mv` and fills in
  `Issue-Fixed-Commit`.

Reports from users arrive as GitHub issues (see
[CONTRIBUTING.md](../.github/CONTRIBUTING.md)). A maintainer writes a file here
once the problem is confirmed. Security problems are written up only after the
fix is released.

## File name

`<UTC timestamp>-<area>-<slug>.md`, for example
`20270104T090000Z-sync-example-problem.md`. The timestamp is when the problem
was filed, so the files sort by age.

Areas: `ledger`, `classify`, `sync`, `command`, `pages`, `reports`, `backup`, `access`, `docs`.

## Format

```markdown
---
Issue-Severity: CRITICAL | HIGH | MEDIUM | LOW
Issue-Class: security | bug | spec-mismatch | missing
Issue-Commit: <full hash of the commit where the problem was observed>
Issue-Fixed-Commit: <full hash, once fixed>
---

# <One-line title>

*Filed: 2027-01-04T09:00:00Z*
*Area: sync*

> The code may have changed since `Issue-Commit`. Check the current code
> before relying on the line references below.

---

## Description

What is wrong and what it affects.

## Evidence

File and line references, test names, command output. Made-up figures only.

## Steps to Reproduce

1. ...
   Expected: ...
   Actual: ...

## Fix

Only in `things-that-now-work/`: what changed and which tests cover it.
```

Severity:

- **CRITICAL**: someone else can read or change the ledger, or figures are lost or
  wrong without any sign of it.
- **HIGH**: a documented feature does not work.
- **MEDIUM**: a feature works only partly, or fails in a common setup.
- **LOW**: an edge case, a confusing message, or a robustness gap.
