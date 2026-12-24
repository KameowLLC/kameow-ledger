# 10. The cards the AI and the owner's history agree on can be confirmed at once

Date: 2026-12-12 · Status: accepted. Supersedes the sentence "Every card is still confirmed one by one. There is no bulk confirm." of [ADR 0009](0009-ai-suggests-owner-confirms.md)

## Context

ADR 0009 made every AI 分類 wait in 待確認, and the owner confirms each card. The design canvas (artboard `Review`)
adds a button 「確認全部有把握的（N 筆）」. With every AI 分類 on 待確認, a sync can bring many cards the owner would
confirm unchanged.

## Decision

The owner decided (2026-12-12) to build it, with these limits:

- **Which cards**: a card is 有把握 when the AI filed it with a confidence at or above the 信心度門檻 **and** its
  「這個對象以後都這樣分」 is pre-checked (the owner confirmed the same 分類 for the payee at least 確認筆數 times; never a
  Treasury card, a 待分類 one or one with no payee). Both the AI and the owner's history must agree. A 交易 at or above
  the 大額門檻 is not 有把握 either: a large amount is always looked at on its own (Claude's default, kept from the old
  auto-pass rule; the owner may revisit it).
- **No 規則 in bulk**: the button confirms the 分類 only. A 規則 is still made from a card's own 確認.
- **What the owner saw**: the button sends the cards the page showed, each with the 分類 it showed, and asks once more
  before it sends. Each is confirmed through `reviewTxn`, so each has the same checks and audit entry as its own 確認.
  A card that changed since the page was opened (another 分類, no longer 有把握, no longer waiting, a closed month, gone)
  is skipped, and the page says how many were.
  *Note (2026-12-24):* the button sends the day, the amount and the payee each card showed too, and a card on which one
  of them changed is skipped. One confirmed meanwhile, on its own or by a 規則, is not counted: there is nothing left to
  look at.

The AI still never confirms anything: the owner presses the button and confirms the dialog. Hard rule 3 holds.

## Consequences

- The cards marked 「有把握」 are the ones the owner can skim; 「AI 沒把握」 and the rest are still confirmed one by one.
- Raising 確認筆數 or the 信心度門檻 on 設定 makes fewer cards 有把握; 確認筆數 0 makes none.
- A card whose 分類 the owner changed in its list but did not confirm is confirmed on the 分類 the page showed: the
  button reads the page as it was drawn. The owner confirms such a card on its own first.
