-- 提醒事項加上類別（訂閱、續約、報稅、其他），並記下由哪個交易對象偵測而來。
ALTER TABLE deadlines ADD COLUMN category TEXT NOT NULL DEFAULT 'other' CHECK (category IN ('subscription', 'renewal', 'tax', 'other'));
ALTER TABLE deadlines ADD COLUMN payee_norm TEXT;
UPDATE deadlines SET category = 'tax' WHERE kind IN ('form_5472', 'wy_annual_report');

-- AI 從交易紀錄偵測到的訂閱和續約建議。同一個對象只建議一次：加入或忽略後就不再出現。
CREATE TABLE reminder_suggestions (
  id            TEXT PRIMARY KEY,
  payee_norm    TEXT NOT NULL UNIQUE,
  title         TEXT NOT NULL,
  category      TEXT NOT NULL CHECK (category IN ('subscription', 'renewal', 'tax', 'other')),
  repeat_months INTEGER NOT NULL CHECK (repeat_months IN (1, 3, 12)),
  next_due      TEXT NOT NULL,
  note          TEXT,
  reason        TEXT,
  confidence    REAL,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'added', 'dismissed')),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
