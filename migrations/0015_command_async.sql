-- AI 指令改在背景回答：每一輪有狀態（running 回答中、done 完成、failed 失敗）、目前進度和錯誤原因。
ALTER TABLE command_turns ADD COLUMN status TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('running', 'done', 'failed'));
ALTER TABLE command_turns ADD COLUMN progress TEXT;
ALTER TABLE command_turns ADD COLUMN error TEXT;
