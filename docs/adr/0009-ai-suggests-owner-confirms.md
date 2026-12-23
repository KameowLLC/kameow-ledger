# 9. The AI suggests, the owner confirms every 分類

Date: 2026-12-11 · Status: accepted; its "no bulk confirm" sentence is superseded by [0010](0010-confirm-the-sure-cards-at-once.md)

## Context

分類 runs in order: 固定對應, then 規則, then the AI, then the final check (`finalReview` in
`src/classify/engine.ts`). Until now the final check let an AI answer pass on its own (自動通過, `review_status =
'auto'`, never shown on 待確認) when all of these held:

- its confidence was at least the 設定 page's 信心度門檻 (default 0.85);
- the owner had confirmed that 會計科目 for the payee at least the 確認筆數 (default 2) times;
- the amount was below the 大額門檻.

So part of the ledger was filed by the AI with nobody looking at it. Hard rule 3 ("the AI proposes; the owner
confirms") held for the AI 指令, but not for the classifier.

## Decision

The owner decided: 「所有 AI 都要人工確認，AI 只是提出建議」. **Every AI 分類 waits in 待確認 for the owner**, however
sure the AI is and however often the owner confirmed the same 分類 before. This covers the queue after a sync and 請 AI
重新分類 (on 待確認, 交易明細 and through an AI 指令 提案). After this, a 交易 leaves 待確認 without the owner only
through a 固定對應 or a 規則 the owner set; those are not AI and are unchanged.

AI 分類 is the core of the tool, so the two settings stay, with new jobs on the 待確認 page:

- **信心度門檻**: a card whose AI suggestion's confidence is below it is marked 「AI 沒把握」 and listed first. The other
  cards keep their order. (The page's two confidence orders already order by confidence and are left as they are.)
- **確認筆數**: 「這個對象以後都這樣分」 is checked already when the owner confirmed the card's 分類 for its payee at
  least that many times. The count is the history the AI is sent with a 交易: effective 分類, confirmed, 已入帳, not a
  調整's own row, the 交易 itself excluded. A payee that keeps coming back thus becomes a 規則, which the owner sets by
  confirming the card.

Every card is still confirmed one by one. There is no bulk confirm. (Superseded by ADR 0010: the cards marked 有把握 can
be confirmed at once.)

## Consequences

- A future review should not propose letting the AI pass on its own again, "to save the owner time": that is the
  decision this record reverses. The way to save time is a 規則, which the pre-checked box makes one click.
- 待確認 holds more cards after each sync. The 「AI 沒把握」 mark and order tell the owner where to look first.
- The settings keep their stored keys (`confidence_threshold`, `ai_trust_min_confirmed`), so nothing is migrated. Their
  labels on 設定 and 紀錄 say what they now do, and the AI 指令's `system_status` tool reports them as
  `ai_unsure_below` and `rule_precheck_min_confirmed`.
- 交易 the AI passed before this change keep their `auto` review status: production had not been set up, so none of
  them is real. `review_status = 'auto'` stays for 固定對應 and 規則.
