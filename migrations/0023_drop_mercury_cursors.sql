-- The 'mercury_cursors' settings row that 0017 kept goes: every account holds its own Mercury sync position
-- (money_accounts.sync_position) and no code reads the old row. Production was never deployed before 0017, so no old
-- code is left that resumes from it.
DELETE FROM settings WHERE key = 'mercury_cursors';
