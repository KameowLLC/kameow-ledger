# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- First public version.

### Changed

- 股東往來 counts a 交易 corrected with a 調整 once, in the year it happened, under
  the category it has now. The page says how many were corrected; the CSV has a
  new last column, `corrected_from`.

### Fixed

- A 調整 no longer counts as money in and money out: in the cash flow on 總覽, in
  the totals of the 交易 list (which now show 調整 apart), and in 沒有收據.
- Form 5472 figures: a loan corrected to a contribution or a distribution was
  counted as three dealings.
