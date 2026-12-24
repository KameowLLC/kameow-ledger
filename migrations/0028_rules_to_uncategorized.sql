-- A 規則 or GL code 對照 to 待分類 (9999) files nothing, and can no longer be made (src/rules.ts). One from before kept the
-- 交易 it matched out of the AI's queue: it is turned off, and stays off until the owner picks another 會計科目.
UPDATE rules SET active = 0 WHERE category_code = '9999';
