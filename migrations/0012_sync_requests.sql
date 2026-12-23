-- 按下「立刻同步」後交給背景（Cloudflare Workflows）執行，這張表記每次的累計進度，網頁輪詢它顯示進度條。
CREATE TABLE IF NOT EXISTS sync_requests (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL DEFAULT 'running', -- running / done / failed
  round INTEGER NOT NULL DEFAULT 0,
  inserted INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  classified INTEGER NOT NULL DEFAULT 0,
  paired INTEGER NOT NULL DEFAULT 0,
  accounts INTEGER NOT NULL DEFAULT 0,
  pending_accounts INTEGER NOT NULL DEFAULT 0,
  ai_remaining INTEGER NOT NULL DEFAULT 0,
  sync_error TEXT,
  ai_error TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS ix_sync_requests_started ON sync_requests(started_at);
