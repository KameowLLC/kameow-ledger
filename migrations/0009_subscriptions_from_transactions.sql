-- 訂閱不再是提醒事項：改成從交易紀錄直接算出來的清單。
-- 原本標成訂閱的提醒事項保留，類別改成其他；還沒處理的訂閱建議刪掉。
UPDATE deadlines SET category = 'other' WHERE category = 'subscription';
DELETE FROM reminder_suggestions WHERE category = 'subscription' AND status = 'open';
