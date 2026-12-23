# 7. No general journal

Date: 2026-12-09 · Status: accepted

The sidebar carried a greyed-out 「分錄」 entry, marked 「開發中」, for a general journal: entries whose debit and
credit categories the owner picks by hand, such as depreciation, the amortisation of a prepaid expense or a year-end
adjusting entry. It came from Mercury's menu, not from the original plan, and no page was ever built for it. The owner
decided that the system has no general journal, and the entry is removed.

The ledger of this single-member LLC is kept on a cash basis. The only transactions that do not come from the bank are
股東代墊 (an expense the owner paid personally) and 調整 (the pair that sums to zero and corrects a closed month).
Year-end adjusting entries are the accountant's work when the return is prepared; they stay in the accountant's papers,
not in this ledger.

## Consequences

- The data model keeps what it has: no liability categories (`categories.kind`) and no transaction without a money
  account (`transactions.account_id` is required). Adding a general journal later means a migration, a new write path
  in `src/ledger/write.ts`, and reports that read it.
- The reports (profit and loss, Form 5472 figures) are cash-basis numbers built from bank transactions, 股東代墊 and
  調整. Accrual adjustments the accountant makes do not appear in them.
