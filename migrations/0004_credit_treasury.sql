-- 信用卡和 Treasury 帳戶。
-- kind 的 CHECK 改不了（SQLite 要重建表，而 D1 不能在遷移裡關掉外鍵檢查，有交易時重建會失敗），
-- 所以這兩種帳戶的 kind 一樣是 'bank'（從銀行同步、要做餘額核對的帳戶），用 subtype 區分。
ALTER TABLE money_accounts ADD COLUMN subtype TEXT NOT NULL DEFAULT 'deposit' CHECK (subtype IN ('deposit','credit','treasury'));

-- Treasury 的市值變動（基金淨值、公債折價攤提）。報稅上怎麼認列由會計師判斷，所以一律人工確認。
INSERT INTO categories (code, name, kind, irs_ref, description, always_review, is_5472, active, sort_order) VALUES
('4970','投資市值變動','income','由會計師判斷','Treasury 帳戶裡投資部位的市值變動，不是利息也不是股利。',1,0,1,150);

UPDATE categories SET description = '公司自己的帳戶之間互轉，包括轉進轉出 Treasury、用銀行帳戶繳 Mercury 信用卡帳單。' WHERE code = '8000';
UPDATE categories SET description = '銀行存款的利息、Treasury 的利息、股利和債券配息。' WHERE code = '4900';
UPDATE categories SET description = '電匯費、帳戶費、換匯費、Treasury 管理費。' WHERE code = '6910';
