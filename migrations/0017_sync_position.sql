-- Where a Mercury import cut short goes on (src/sync/mercury.ts) moves from the owner's settings, where one
-- 'mercury_cursors' row held it for every account, to the account it belongs to, beside last_synced_at. NULL: the last
-- sync read the account to the end.
ALTER TABLE money_accounts ADD COLUMN sync_position TEXT;

-- Each account's position is copied as it was saved, so an import in progress goes on where it stopped.
UPDATE money_accounts SET sync_position = (
  SELECT c.value
  FROM settings s, json_each(CASE WHEN json_valid(s.value_json) THEN s.value_json ELSE '{}' END) c
  WHERE s.key = 'mercury_cursors' AND c.key = money_accounts.id
);

-- The 'mercury_cursors' row stays: code deployed before this migration still reads and writes it, and keeps resuming
-- from it until the new code is deployed. The new code never touches it; a later migration deletes it.
