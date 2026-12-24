-- How far down a listing that gives the newest 交易 first (Stripe, Treasury) has been read (src/sync/import.ts): the
-- external id of the newest one there was when it was last read to its end. Everything from that one down is in the
-- ledger. NULL: not known, so the next run reads the listing to its end once.
ALTER TABLE money_accounts ADD COLUMN read_to TEXT;

-- The position of an import cut short now also says what that run began with and what it reads down to. For one saved
-- before, neither is known: it goes on at its page to the end of the listing.
UPDATE money_accounts SET sync_position = json_object('page', json(sync_position)) WHERE sync_position IS NOT NULL;
