-- The Mercury deposits from Stripe that were put right once (ADR 0011 §13): a deposit filed as something other
-- than 8000 that is the Mercury side of a Stripe payout is sent back to 待確認 with 8000 suggested (action 'reopened',
-- open month) or gets an 調整 proposal (action 'proposed', closed month) once, and never again after the owner decides
-- otherwise. One row per deposit; payout_txn_id is the payout it matched when it was put right. No foreign keys, so a
-- later rebuild of transactions (as 0024 did) does not have to carry this table.
CREATE TABLE stripe_deposit_fixes (
  txn_id        TEXT PRIMARY KEY,
  payout_txn_id TEXT NOT NULL,
  action        TEXT NOT NULL CHECK (action IN ('reopened', 'proposed')),
  created_at    TEXT NOT NULL
);
