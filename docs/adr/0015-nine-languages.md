# 15. Nine languages, each written for its own readers and checked by one test

Date: 2026-12-25 · Status: accepted (the owner's decision)

## Context

[ADR 14](0014-languages.md) made another language a matter of one file, and began with Chinese and English. The owner
asked for the mainstream ones. A foreign owner of a US LLC can be anywhere: the founders Stripe Atlas counts outside the
US are [spread over many countries](https://stripe.com/blog/stripe-atlas-startups-in-2025-year-in-review), none with a
large part of them.

Nobody who works on this program reads all of these languages. A wrong word is not only ugly here: a button that says
"void" for "delete", or a refusal without its figure, is about a company's books.

## Decision

- **Nine languages**: Traditional Chinese (the source), Simplified Chinese, English, Japanese, Korean, Spanish,
  Portuguese, French and German.
- **Each is written for the readers it has, not derived from another.** Simplified Chinese is a translation into the
  words of programs in Mainland China, because its words differ, not only its characters (設定 is 设置, 帳本 is 账本).
  Portuguese is Brazil's, French that of France, and Spanish the one all of Latin America understands, with *tú*.
- **The top of each file says how the language is written here**: whom it addresses and how, the form of a button, and the
  terms that are easy to get wrong. One term has one word.
- **Amounts, dates and codes are the same in all of them** (`$1,234.56`, `2026-03-05`). The books are in US dollars, and
  the owner compares them with Mercury, Stripe and an IRS form, which write `$1,234.56` for everybody: a decimal comma
  beside them would have every figure read twice. A date with the year first is read the same in every country.
- **A translation is made by one and read by another**, who has not written it, against the source and on the pages.
- **The first translations were read again, and the corrections voted on.** Three readers read each language, each alone.
  What they proposed went to three voters who had proposed nothing and were not told which text was the present one, and
  only what two of them chose was changed: one reader's correction is often a matter of taste. A later correction needs no
  vote, but a term is changed everywhere or nowhere.
- **`test/translations.test.mjs` is the check**, by itself in CI and in `make check`. For every text of every language it
  looks at what can be told without knowing what the text means: its values, elements, figures and plural forms; that it
  calls a page or a button what that is called where it stands; that no text was left in another language, or in the
  characters or the words of another region; its punctuation. The Chinese source is checked for one thing: each name it
  gives in 「」 is what a page, a button or a field is called. How a language is written is a table in it, so the reason
  for a refusal is beside the rule. `e2e/languages.e2e.ts` opens every page in every language, at the width of a computer
  and of a phone, and finds the words that have no room there. It does so in a font with wide letters: in the one a
  computer has for itself, words that have room on a Mac have none on Linux.
- **Before the settings are read, the browser's language counts with its script**: zh-TW and zh-HK are Traditional
  Chinese, zh-CN and zh alone are Simplified.

## Alternatives

- *Converting Traditional to Simplified Chinese by program.* It changes the characters and leaves the words, which is what
  makes such a page read as foreign.
- *An AI that judges the translations in CI.* It needs a key, and CI has none so that a fork runs the same checks. And it
  would not say the same of the same text twice.
- *A translation platform.* The texts change in the commit that changes the page, and a missing one does not compile. A
  second place would have to be kept in step with that.

## Consequences

- A new text, or new wording of an old one, needs eight translations in the same commit.
- The check finds no wrong meaning. Such a mistake is reported as an issue
  ([CONTRIBUTING.md](../../.github/CONTRIBUTING.md)); a wrong word that another region would use goes into the check's
  table when it is corrected.
- A language written from right to left (Arabic, Hebrew) is more than a file: the style sheet knows left and right.
