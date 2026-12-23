-- 期限提醒。內建期限（Form 5472、懷俄明州年報）由系統依公司成立日產生，key 不重複；自訂期限 key 是 NULL。

CREATE TABLE deadlines (
  id            TEXT PRIMARY KEY,
  key           TEXT UNIQUE,               -- 內建期限：<kind>:<年份>；自訂：NULL
  kind          TEXT NOT NULL CHECK (kind IN ('form_5472','wy_annual_report','custom')),
  title         TEXT NOT NULL,
  due_date      TEXT NOT NULL,             -- YYYY-MM-DD
  note          TEXT,
  repeat_yearly INTEGER NOT NULL DEFAULT 0, -- 只用在自訂期限：完成後自動產生明年的
  extended      INTEGER NOT NULL DEFAULT 0, -- Form 5472 已申請延期（Form 7004）
  done_at       TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX ix_deadlines_open ON deadlines(due_date) WHERE done_at IS NULL;
