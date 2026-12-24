# 14. The pages and mails are in the owner's language, and the Chinese text is the key

Date: 2026-12-24 · Status: accepted (the owner's decision)

## Context

The pages and mails were in Traditional Chinese only: about 1,200 texts, each written where it is used. The owner asked
for a switch on every page, with Chinese and English to begin with.

A table of labels is not enough. A refusal is made in `src/ledger/write.ts` and read on a page, or by the AI. A 警示 or a
job's error is written one day and read another. A mail goes out while nobody has a page open. And a text that is missing
in one language is found by whoever meets it, which for the mail about a failed backup can be a year later.

## Decision

- **The code keeps its texts in Traditional Chinese, and each text is its own key** (`src/i18n.ts`).
  `say("還沒有交易")` is that text in the language of now, and `src/i18n/en.ts` has every one in English. A text that is
  not there does not compile, nor does one whose values are not given.
- **What is said later is a `Message`, not a string**: a refusal, a label in a list, a 警示. It becomes words where it is
  read. One that is kept in the database is read in the language of that day, not of the day it was written. What a form
  sends back of what its page showed is as the database has it too, so a switch in between is not taken for a change.
- **What the owner, a bank or an AI wrote is data.** It is put into a text as a value and is never translated. The names
  the ledger starts with (its 會計科目, 股東代墊) are the program's texts until the owner changes them. A column that can
  hold either is always written with `stored`, which marks data that looks like a text of ours or like a Message, and
  read with `said`, so that it comes back as it was. A column that holds only data is never read with `said`: a bank's
  memo can say anything.
- **The language is a setting of the ledger**, `language`, with one control: the switch in the sidebar. It is Chinese until
  the owner changes it. The daily schedule, the mails and the Workflows follow it too. Only a refusal
  before the settings are read (no sign-in, a form sent from another site) goes by the browser.
- **The language is not passed around.** Whatever runs for the owner runs inside `inLang`: a request, the daily schedule,
  a step of a Workflow, the work of a webhook.
- **An AI's instructions stay in Chinese**, one set to keep right. It is told which language to answer in, and the AI
  command also gets the pages' names in that language. The reasons and answers it wrote before a switch stay as they are.
- **What the program writes into the books is plain text in the language of that day**: the description of a 調整, the note
  of a renewal. A closed month does not change (rule 2), so it cannot follow the switch.

## Alternatives

- *Keys such as `txn.empty`, and a file for Chinese too.* The usual way. Reading a page's code would then take a second
  file, and the glossary, the tests and the issues all speak in the Chinese words.
- *A library.* What is needed is about 200 lines, and the types that check a text against its values would be ours in any
  case. The project avoids dependencies.
- *A cookie, or the browser's language.* The mails and the daily schedule have no browser to ask.
- *Letting an AI translate as the page is read.* Slow, paid for, and free to reword a figure or a refusal.

## Consequences

- A new text needs its English in the same commit. Rewording the Chinese changes the key: `en.ts` has to follow. A
  Message kept under the old wording is then read as it was written.
- Tests find what the types cannot: `test/texts.test.mjs` a Chinese text that does not go through `src/i18n.ts`, and a
  translation nothing says any more; `test/languages.test.ts` any Chinese character on a page, in a mail or in a refusal
  while the owner reads English.
- Nothing finds a translation that is wrong where it stands. One Chinese word can need two in English (關帳 is a page and
  a button): such a text has a note after `##`, which is never shown, and a translation has to be read on its page.
- Another language is a line in `LANGS` and a file like `en.ts`, named in `TEXTS`. The compiler lists what is missing.
  *Note (2026-12-25):* there are nine now, and a test that reads the translations ([ADR 15](0015-nine-languages.md)).
- Codes, file names and the columns of a CSV are the same in every language. The names of 會計科目 and 帳戶 in a CSV, and
  the 描述 the ledger gives a Stripe 交易 (its fee, a refund), are not. A webhook's sender is answered in Chinese, as
  before.
