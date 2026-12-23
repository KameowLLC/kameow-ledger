-- 偵測續約 moved into the AI 指令: what it finds is a 新增提醒事項 提案, and the 提醒事項 page's AI 建議 are gone.
-- A payee the owner turns down (不要 on such a 提案) is remembered here for good and never proposed again; a 提醒事項 it
-- added keeps its payee (deadlines.payee_norm), so that payee is not proposed while the 提醒事項 is open.
-- The AI 建議 the owner dismissed carry over as turned down. The open ones are dropped (the next 偵測續約 proposes them
-- again); one the owner added is remembered by the 提醒事項 it became, which kept its payee.
CREATE TABLE renewal_turned_down (
  payee_norm     TEXT PRIMARY KEY,
  title          TEXT NOT NULL,   -- what was proposed for it
  turned_down_at TEXT NOT NULL
);

INSERT INTO renewal_turned_down (payee_norm, title, turned_down_at)
SELECT payee_norm, title, updated_at FROM reminder_suggestions WHERE status = 'dismissed';

DROP TABLE reminder_suggestions;
