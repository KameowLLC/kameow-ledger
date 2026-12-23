-- Second line of defence for two rules the code already holds (src/ledger/write.ts, src/command/run.ts).

-- A closed month does not change, its review status included: a 交易 in it cannot be confirmed, or sent back to
-- 待確認 (ADR 0003). trg_txn_locked_update (0001) covers the accounting columns; this covers review_status.
CREATE TRIGGER trg_txn_locked_review
BEFORE UPDATE OF review_status ON transactions
WHEN OLD.status = 'posted'
 AND NEW.review_status IS NOT OLD.review_status
 AND EXISTS (SELECT 1 FROM period_locks WHERE period = substr(OLD.txn_date, 1, 7))
BEGIN
  SELECT RAISE(ABORT, 'period locked');
END;

-- A 提案 is decided once. Confirming one claims it (status = 'confirmed') in the same batch that records its 交易, so
-- confirming a 提案 that is no longer open, a second time included, aborts that whole batch and records nothing. A
-- decided 提案 keeps its status; dismissing a dismissed one again changes nothing and is let through.
CREATE TRIGGER trg_proposal_decided_once
BEFORE UPDATE OF status ON command_proposals
WHEN OLD.status IS NOT 'open' AND (NEW.status = 'confirmed' OR NEW.status IS NOT OLD.status)
BEGIN
  SELECT RAISE(ABORT, 'proposal already decided');
END;
