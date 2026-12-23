# 1. What the AI sees

Date: 2026-12-09 · Status: accepted

## Context

Hard rule 9 says that what is sent to the AI stays as `docs/usage.md` describes. The guide said a
classification call sends only the date, amount, direction, account name, payee and description. The classifier sent
more for every 交易: the account type, the 會計科目 codes the owner confirmed for the same payee, eight clues from
Mercury's raw data (transaction kind, counterparty nickname, Mercury's category and category name, GL codes, merchant
category, foreign currency, kinds of related transactions), and, when the owner asks the AI to classify again, the
owner's free-text hint. None of them is an account number, a routing number or an address, but the description of
record was wrong, and nothing would notice the next field added.

The same weakness had a structural cause: four places decided what leaves for an AI, and the AI 指令's `get_txn`
and `list_reminders` tools read page loaders, so the 交易明細 page's Mercury link and attachment file names reached the
AI through `get_txn`, and any row added to that page would have too.

## Decision

The owner decided to keep the extra classification fields: they make classification better, and none of them identifies
an account.

- `docs/usage.md`, *What is sent to the AI*, lists every field sent, for each AI use (分類, the AI 指令, 續約偵測), and what is never sent.
- One module, `src/ai-view.ts`, shapes every 交易, payee summary and 會計科目 table an AI reads, and converts amounts to
  US dollars at that edge. The classifier, the AI 指令's tools and the renewal detector use it; no AI tool reads a page
  loader.
- `test/ai-view.test.ts` pins the exact key set each use sends, through the real code path with a fake AI. A new field
  fails that test until the guide and the expected list change with it, in the same pull request.

## Consequences

- A reviewer reads one file, and one section of the guide, to know what the AI can see.
- Adding a field to an AI payload is a deliberate change: code, guide and test together.
- `get_txn` no longer sends the Mercury dashboard link, Mercury's attachment file names or the check number, and no
  longer repeats what the 交易 already carries (the bank's payee name, description, memo, note and Treasury security).
- Every AI payload carries amounts the same way, as a USD number; the classifier's `amount_usd` changed from a string
  to a number.
- The shapes are plain JSON data, so a second AI provider reuses them unchanged.
