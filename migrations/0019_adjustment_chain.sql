-- A 調整 starts from the 交易's effective 分類 (src/ledger/write.ts): its own, or the one its latest 調整 booked.

-- Every read of a 交易 the action rules judge (the 交易 list, 待確認, 交易明細, the AI 指令) sums the 調整 of each
-- row it shows, so they are looked up by the 交易 they correct.
CREATE INDEX ix_txn_adjusts ON transactions(adjusts_txn_id) WHERE adjusts_txn_id IS NOT NULL;

-- Second line of defence: a 調整 follows the 交易 as it stands when it is written. Its reversal (minus the 交易's
-- amount) must take the amount out of the 會計科目 that holds it now, and its rebook (the 交易's amount) must come
-- right after a reversal, when the 交易 and its 調整 sum to 0. A 調整 read before another one was recorded (the same
-- form sent twice, say) would reverse a 分類 the 交易 no longer has, so it aborts its whole batch. A $0 交易 moves no
-- money, so this cannot tell its two rows apart; the code does not adjust one.
CREATE TRIGGER trg_txn_adjust_chain
BEFORE INSERT ON transactions
WHEN NEW.adjusts_txn_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'adjusted meanwhile')
  FROM transactions o
  WHERE o.id = NEW.adjusts_txn_id
    AND o.amount_cents != 0
    AND NOT (
      (NEW.amount_cents = -o.amount_cents
        AND (CASE WHEN o.category_code = NEW.category_code THEN o.amount_cents ELSE 0 END)
          + (SELECT COALESCE(SUM(a.amount_cents), 0) FROM transactions a
             WHERE a.adjusts_txn_id = o.id AND a.status = 'posted' AND a.category_code = NEW.category_code) = o.amount_cents)
      OR (NEW.amount_cents = o.amount_cents
        AND o.amount_cents + (SELECT COALESCE(SUM(a.amount_cents), 0) FROM transactions a
             WHERE a.adjusts_txn_id = o.id AND a.status = 'posted') = 0)
    );
END;
