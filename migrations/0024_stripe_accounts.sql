-- Stripe becomes an account of the ledger (ADR 0011): a Stripe account is a money_accounts row with source and subtype
-- 'stripe', and each Stripe balance transaction a 交易 with source 'stripe'. SQLite cannot alter a CHECK, so both tables
-- are rebuilt: every column, row, index and trigger is kept as it was (0001, 0004, 0017, 0018, 0019), only the CHECKs on
-- source and subtype allow 'stripe'.
--
-- D1 keeps foreign keys on inside a migration; they can only be deferred to its end. Dropping a table other rows point
-- at (transactions and daily_balances at money_accounts; receipts and the 交易's own links at transactions) counts each
-- of those rows as a violation, and only putting the row they point at back clears it. So each table is copied aside,
-- dropped, created again under its own name, and filled from the copy: every row that comes back clears the violations
-- its drop counted. (Creating a table under another name and renaming it would leave them counted, and the migration
-- would fail on a database with 交易 in it, which is what kept 0004 from rebuilding money_accounts.)
PRAGMA defer_foreign_keys = on;

CREATE TABLE money_accounts_copy AS SELECT * FROM money_accounts;
DROP TABLE money_accounts;

CREATE TABLE money_accounts (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('bank','owner')),
  source        TEXT NOT NULL CHECK (source IN ('mercury','manual','stripe')),
  external_id   TEXT,
  opening_balance_cents INTEGER NOT NULL DEFAULT 0,
  opening_date  TEXT NOT NULL,
  source_balance_cents  INTEGER,
  source_balance_at     TEXT,
  last_synced_at        TEXT,
  active        INTEGER NOT NULL DEFAULT 1,
  subtype TEXT NOT NULL DEFAULT 'deposit' CHECK (subtype IN ('deposit','credit','treasury','stripe')),
  sync_position TEXT
);

INSERT INTO money_accounts (id, name, kind, source, external_id, opening_balance_cents, opening_date, source_balance_cents, source_balance_at, last_synced_at, active, subtype, sync_position)
SELECT id, name, kind, source, external_id, opening_balance_cents, opening_date, source_balance_cents, source_balance_at, last_synced_at, active, subtype, sync_position FROM money_accounts_copy;
DROP TABLE money_accounts_copy;

CREATE TABLE transactions_copy AS SELECT * FROM transactions;
DROP TABLE transactions;

CREATE TABLE transactions (
  id            TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL REFERENCES money_accounts(id),
  source        TEXT NOT NULL CHECK (source IN ('mercury','manual','stripe')),
  external_id   TEXT,
  txn_date      TEXT NOT NULL,
  source_date   TEXT NOT NULL,
  source_ts     TEXT,
  amount_cents  INTEGER NOT NULL,
  payee_raw     TEXT,
  payee_norm    TEXT,
  description   TEXT,
  category_code TEXT NOT NULL DEFAULT '9999' REFERENCES categories(code),
  status        TEXT NOT NULL CHECK (status IN ('pending','posted','void')),
  review_status TEXT NOT NULL CHECK (review_status IN ('auto','needs_review','confirmed')),
  classified_by TEXT,
  ai_confidence REAL,
  ai_reason     TEXT,
  ai_attempts   INTEGER NOT NULL DEFAULT 0,
  linked_txn_id TEXT REFERENCES transactions(id),
  adjusts_txn_id TEXT REFERENCES transactions(id),
  note          TEXT,
  raw_json      TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  updated_by    TEXT NOT NULL
);

-- Filled before its triggers are created, so the closed-month and 調整 guards do not judge rows that are only being put
-- back.
INSERT INTO transactions (id, account_id, source, external_id, txn_date, source_date, source_ts, amount_cents, payee_raw, payee_norm, description, category_code, status, review_status, classified_by, ai_confidence, ai_reason, ai_attempts, linked_txn_id, adjusts_txn_id, note, raw_json, created_at, updated_at, updated_by)
SELECT id, account_id, source, external_id, txn_date, source_date, source_ts, amount_cents, payee_raw, payee_norm, description, category_code, status, review_status, classified_by, ai_confidence, ai_reason, ai_attempts, linked_txn_id, adjusts_txn_id, note, raw_json, created_at, updated_at, updated_by FROM transactions_copy;
DROP TABLE transactions_copy;

-- 0001's indexes and triggers, as they were.
CREATE UNIQUE INDEX ux_txn_source ON transactions(source, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX ix_txn_date   ON transactions(txn_date);
CREATE INDEX ix_txn_cat    ON transactions(category_code, txn_date);
CREATE INDEX ix_txn_acct   ON transactions(account_id, txn_date);
CREATE INDEX ix_txn_review ON transactions(review_status) WHERE review_status = 'needs_review';

CREATE TRIGGER trg_txn_locked_update
BEFORE UPDATE OF amount_cents, txn_date, category_code, status, account_id ON transactions
WHEN OLD.status = 'posted'
 AND EXISTS (SELECT 1 FROM period_locks WHERE period = substr(OLD.txn_date, 1, 7))
 AND (NEW.amount_cents IS NOT OLD.amount_cents OR NEW.txn_date IS NOT OLD.txn_date
   OR NEW.category_code IS NOT OLD.category_code OR NEW.status IS NOT OLD.status
   OR NEW.account_id IS NOT OLD.account_id)
BEGIN
  SELECT RAISE(ABORT, 'period locked');
END;

CREATE TRIGGER trg_txn_locked_move
BEFORE UPDATE OF txn_date, status ON transactions
WHEN NEW.status = 'posted'
 AND (OLD.status IS NOT 'posted' OR NEW.txn_date IS NOT OLD.txn_date)
 AND EXISTS (SELECT 1 FROM period_locks WHERE period = substr(NEW.txn_date, 1, 7))
BEGIN
  SELECT RAISE(ABORT, 'period locked');
END;

CREATE TRIGGER trg_txn_locked_insert
BEFORE INSERT ON transactions
WHEN NEW.status = 'posted'
 AND EXISTS (SELECT 1 FROM period_locks WHERE period = substr(NEW.txn_date, 1, 7))
BEGIN
  SELECT RAISE(ABORT, 'period locked');
END;

CREATE TRIGGER trg_txn_no_delete
BEFORE DELETE ON transactions
BEGIN
  SELECT RAISE(ABORT, 'transactions are never deleted');
END;

-- 0018's guard, as it was.
CREATE TRIGGER trg_txn_locked_review
BEFORE UPDATE OF review_status ON transactions
WHEN OLD.status = 'posted'
 AND NEW.review_status IS NOT OLD.review_status
 AND EXISTS (SELECT 1 FROM period_locks WHERE period = substr(OLD.txn_date, 1, 7))
BEGIN
  SELECT RAISE(ABORT, 'period locked');
END;

-- 0019's index and guard, as they were.
CREATE INDEX ix_txn_adjusts ON transactions(adjusts_txn_id) WHERE adjusts_txn_id IS NOT NULL;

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

-- The 「Stripe 商品」 condition of a 規則: the Stripe product ID it matches (the name can change in Stripe, the ID cannot).
ALTER TABLE rules ADD COLUMN stripe_product_id TEXT;

-- Which webhook an event came from; every event so far came from Mercury.
ALTER TABLE webhook_events ADD COLUMN source TEXT NOT NULL DEFAULT 'mercury' CHECK (source IN ('mercury','stripe'));

-- 4000 holds the gross amount of a Stripe payment now (its fee goes to 6020, the payout to 8000). A description the
-- owner rewrote is kept.
UPDATE categories SET description = '客戶付的款項：Stripe 收款以客戶付的總額記入（手續費另記 6020，撥款到銀行是內部轉帳）；其他平台撥款。'
WHERE code = '4000' AND description = '客戶付的款項、平台撥款（Stripe、PayPal 等撥進銀行的淨額）。';
