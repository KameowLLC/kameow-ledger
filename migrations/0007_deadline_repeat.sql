-- 提醒事項可以每月、每季、每年重複（原本只有每年）。repeat_months：0 = 不重複，1 = 每月，3 = 每季，12 = 每年。
-- repeat_yearly 留著不刪（D1 不方便改表），程式改看 repeat_months。
ALTER TABLE deadlines ADD COLUMN repeat_months INTEGER NOT NULL DEFAULT 0 CHECK (repeat_months IN (0, 1, 3, 12));
UPDATE deadlines SET repeat_months = 12 WHERE repeat_yearly = 1;
