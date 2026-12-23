-- AI 指令頁的對話紀錄。最後一次活動後 7 天由每日排程刪除（連同附件）。
CREATE TABLE command_conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_command_conversations_updated ON command_conversations(updated_at);

-- 一問一答。api_json 是這一輪送給 AI 和 AI 回的訊息（下一輪照原樣送回去）；附件只存 R2 的路徑，不存內容。
CREATE TABLE command_turns (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES command_conversations(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  user_text TEXT NOT NULL,
  files_json TEXT NOT NULL DEFAULT '[]',
  answer TEXT NOT NULL,
  model TEXT NOT NULL,
  api_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (conversation_id, seq)
);

-- AI 的提案。open 等你確認；confirmed 記了帳（txn_id）；dismissed 你按了不要。
CREATE TABLE command_proposals (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES command_conversations(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL REFERENCES command_turns(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('owner_paid', 'category')),
  data_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'confirmed', 'dismissed')),
  txn_id TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_command_proposals_conv ON command_proposals(conversation_id);
