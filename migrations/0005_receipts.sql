-- 收據：檔案在 R2（receipts/ 底下），這裡記對應的交易和檔案資訊。
CREATE TABLE receipts (
  id            TEXT PRIMARY KEY,
  txn_id        TEXT NOT NULL REFERENCES transactions(id),
  r2_key        TEXT NOT NULL UNIQUE,
  filename      TEXT NOT NULL,
  content_type  TEXT NOT NULL,
  size_bytes    INTEGER NOT NULL,
  sha256        TEXT NOT NULL,
  uploaded_at   TEXT NOT NULL,
  uploaded_by   TEXT NOT NULL
);
CREATE INDEX ix_receipts_txn ON receipts(txn_id);
