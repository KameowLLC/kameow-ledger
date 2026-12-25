-- On the Schedule C of 2026 line 16b is the interest of a vehicle loan, and other interest, such as a credit card's, moved
-- to 16c. The other lines the 會計科目 name are where they were. An IRS 對應 the owner rewrote is kept.
UPDATE categories SET irs_ref = 'Schedule C 第 16c 行（2025 年度及以前是第 16b 行）'
WHERE code = '6045' AND irs_ref = 'Schedule C 第 16b 行';
