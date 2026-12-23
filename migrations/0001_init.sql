-- 記帳系統精簡版資料表。金額一律是整數「分」，正數 = 錢進到這個帳戶。

CREATE TABLE money_accounts (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('bank','owner')),
  source        TEXT NOT NULL CHECK (source IN ('mercury','manual')),
  external_id   TEXT,
  opening_balance_cents INTEGER NOT NULL DEFAULT 0,
  opening_date  TEXT NOT NULL,
  source_balance_cents  INTEGER,
  source_balance_at     TEXT,
  last_synced_at        TEXT,
  active        INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE categories (
  code          TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('income','expense','asset','equity','transfer','suspense')),
  irs_ref       TEXT,
  description   TEXT NOT NULL,
  always_review INTEGER NOT NULL DEFAULT 0,
  is_5472       INTEGER NOT NULL DEFAULT 0,
  active        INTEGER NOT NULL DEFAULT 1,
  sort_order    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE transactions (
  id            TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL REFERENCES money_accounts(id),
  source        TEXT NOT NULL CHECK (source IN ('mercury','manual')),
  external_id   TEXT,
  txn_date      TEXT NOT NULL,             -- 記帳日（YYYY-MM-DD，懷俄明州時間），報表和關帳都看這個
  source_date   TEXT NOT NULL,             -- 來源的原始日期；晚到的交易兩者會不同
  source_ts     TEXT,
  amount_cents  INTEGER NOT NULL,
  payee_raw     TEXT,
  payee_norm    TEXT,
  description   TEXT,
  category_code TEXT NOT NULL DEFAULT '9999' REFERENCES categories(code),
  status        TEXT NOT NULL CHECK (status IN ('pending','posted','void')),
  review_status TEXT NOT NULL CHECK (review_status IN ('auto','needs_review','confirmed')),
  classified_by TEXT,                      -- fixed / rule:<id> / ai:<模型> / user；NULL = 還沒分類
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
CREATE UNIQUE INDEX ux_txn_source ON transactions(source, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX ix_txn_date   ON transactions(txn_date);
CREATE INDEX ix_txn_cat    ON transactions(category_code, txn_date);
CREATE INDEX ix_txn_acct   ON transactions(account_id, txn_date);
CREATE INDEX ix_txn_review ON transactions(review_status) WHERE review_status = 'needs_review';

CREATE TABLE rules (
  id            TEXT PRIMARY KEY,
  priority      INTEGER NOT NULL DEFAULT 100,
  match_field   TEXT NOT NULL CHECK (match_field IN ('payee_norm','description')),
  match_type    TEXT NOT NULL CHECK (match_type IN ('equals','contains')),
  match_value   TEXT NOT NULL,
  direction     TEXT CHECK (direction IN ('in','out')),
  amount_min_cents INTEGER,
  amount_max_cents INTEGER,
  category_code TEXT NOT NULL REFERENCES categories(code),
  auto_confirm  INTEGER NOT NULL DEFAULT 1,
  active        INTEGER NOT NULL DEFAULT 1,
  hit_count     INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL
);

CREATE TABLE period_locks (
  period        TEXT PRIMARY KEY,          -- YYYY-MM
  locked_at     TEXT NOT NULL
);

CREATE TABLE daily_balances (
  date          TEXT NOT NULL,
  account_id    TEXT NOT NULL REFERENCES money_accounts(id),
  book_balance_cents   INTEGER NOT NULL,
  source_balance_cents INTEGER,
  PRIMARY KEY (date, account_id)
);

CREATE TABLE settings (
  key           TEXT PRIMARY KEY,
  value_json    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE sync_runs (
  id            TEXT PRIMARY KEY,
  job           TEXT NOT NULL,
  started_at    TEXT NOT NULL,
  finished_at   TEXT,
  status        TEXT NOT NULL CHECK (status IN ('running','ok','failed')),
  stats_json    TEXT,
  error         TEXT
);
CREATE INDEX ix_runs_job ON sync_runs(job, started_at);

CREATE TABLE alerts (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  severity      TEXT NOT NULL CHECK (severity IN ('info','warning','error')),
  message       TEXT NOT NULL,
  ref           TEXT,
  created_at    TEXT NOT NULL,
  resolved_at   TEXT
);
CREATE INDEX ix_alerts_open ON alerts(kind, ref) WHERE resolved_at IS NULL;

CREATE TABLE audit_log (
  id            TEXT PRIMARY KEY,
  at            TEXT NOT NULL,
  actor         TEXT NOT NULL,
  action        TEXT NOT NULL,
  entity        TEXT NOT NULL,
  entity_id     TEXT NOT NULL,
  before_json   TEXT,
  after_json    TEXT
);
CREATE INDEX ix_audit_entity ON audit_log(entity, entity_id);

-- 第二道防線：已關帳月份裡的已入帳交易，會計欄位不能改；也不能把交易新增或移進已關帳月份。
-- 正常情況下 src/ledger/write.ts 會先擋下來。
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
