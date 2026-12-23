-- The AI 指令's 提案 take any kind src/command/proposals.ts defines: its PROPOSAL_KINDS is the one list, so a new kind
-- (提醒事項, 會計科目, 規則…) needs no migration. 0014's CHECK on kind named only the first two. What confirming a 提案
-- made or changed is result_id, read as its kind says (a 交易's id, a 提醒事項's id, a 會計科目's code…), where it was
-- txn_id. SQLite cannot drop a CHECK or rename a column inside one, so the table is rebuilt: every row is kept as it
-- was, and so are the index and 0018's trigger.
PRAGMA defer_foreign_keys = on;

CREATE TABLE command_proposals_new (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES command_conversations(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL REFERENCES command_turns(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind != ''),
  data_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'confirmed', 'dismissed')),
  result_id TEXT,
  updated_at TEXT NOT NULL
);

INSERT INTO command_proposals_new (id, conversation_id, turn_id, label, kind, data_json, status, result_id, updated_at)
SELECT id, conversation_id, turn_id, label, kind, data_json, status, txn_id, updated_at FROM command_proposals;

DROP TABLE command_proposals;
ALTER TABLE command_proposals_new RENAME TO command_proposals;
CREATE INDEX ix_command_proposals_conv ON command_proposals(conversation_id);

-- 0018's guard, unchanged: a 提案 is decided once. Confirming one claims it (status = 'confirmed') in the same batch
-- that makes its write, so confirming a 提案 that is no longer open, a second time included, aborts that whole batch and
-- writes nothing. A decided 提案 keeps its status; dismissing a dismissed one again changes nothing and is let through.
CREATE TRIGGER trg_proposal_decided_once
BEFORE UPDATE OF status ON command_proposals
WHEN OLD.status IS NOT 'open' AND (NEW.status = 'confirmed' OR NEW.status IS NOT OLD.status)
BEGIN
  SELECT RAISE(ABORT, 'proposal already decided');
END;
