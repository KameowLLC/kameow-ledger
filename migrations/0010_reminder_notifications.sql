-- 提醒事項的寄信紀錄：上次寄信時的提醒程度和時間，避免同一個階段重複寄。
ALTER TABLE deadlines ADD COLUMN notified_level TEXT;
ALTER TABLE deadlines ADD COLUMN notified_at TEXT;
