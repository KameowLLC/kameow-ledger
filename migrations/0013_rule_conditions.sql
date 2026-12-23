-- 規則改成可以同時設好幾個條件（全部符合才套用）：對象、描述、Mercury 對象、GL code、交易類型、卡片，加上原本的方向和金額範圍。
-- 原本的「比對欄位 + 方式 + 文字」轉成對象或描述條件。
PRAGMA defer_foreign_keys = on;

CREATE TABLE rules_new (
  id               TEXT PRIMARY KEY,
  priority         INTEGER NOT NULL DEFAULT 100,
  payee_type       TEXT CHECK (payee_type IN ('equals','contains')),
  payee_value      TEXT,
  desc_type        TEXT CHECK (desc_type IN ('equals','contains')),
  desc_value       TEXT,
  counterparty_id  TEXT,
  gl_code          TEXT,
  txn_kind         TEXT,
  card_id          TEXT,
  direction        TEXT CHECK (direction IN ('in','out')),
  amount_min_cents INTEGER,
  amount_max_cents INTEGER,
  category_code    TEXT NOT NULL REFERENCES categories(code),
  auto_confirm     INTEGER NOT NULL DEFAULT 1,
  active           INTEGER NOT NULL DEFAULT 1,
  hit_count        INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL
);

INSERT INTO rules_new (id, priority, payee_type, payee_value, desc_type, desc_value, direction, amount_min_cents, amount_max_cents, category_code, auto_confirm, active, hit_count, created_at)
SELECT id, priority,
  CASE WHEN match_field = 'payee_norm' THEN match_type END, CASE WHEN match_field = 'payee_norm' THEN match_value END,
  CASE WHEN match_field = 'description' THEN match_type END, CASE WHEN match_field = 'description' THEN match_value END,
  direction, amount_min_cents, amount_max_cents, category_code, auto_confirm, active, hit_count, created_at
FROM rules;

DROP TABLE rules;
ALTER TABLE rules_new RENAME TO rules;
CREATE INDEX IF NOT EXISTS ix_rules_gl ON rules(gl_code);
