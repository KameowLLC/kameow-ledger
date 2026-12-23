-- The liveness rule of a background run (src/background-run.ts), on the two tables that use it: which attempt (the
-- Workflow instance) holds the row, and when it last reported. A run is over once it has been quiet for too long.
ALTER TABLE sync_requests ADD COLUMN attempt TEXT;
ALTER TABLE sync_requests ADD COLUMN alive_at TEXT;
-- A 立刻同步 Workflow started before this was named after its row.
UPDATE sync_requests SET attempt = id, alive_at = started_at;

ALTER TABLE command_turns ADD COLUMN attempt TEXT;
ALTER TABLE command_turns ADD COLUMN alive_at TEXT;
-- An answer's Workflow had an id nobody kept: an answer still running now cannot write; it fails when it goes quiet
-- and can be retried.
UPDATE command_turns SET alive_at = created_at;
