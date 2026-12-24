// CSV 匯出的內容。網頁下載和封存信的附件共用，欄位才會一致。
import { UNCATEGORIZED } from "../category-roles";
import type { TxnRowData } from "../ledger/query";
import { csvCell, fmtDollars as usd } from "../lib/util";
import { ownerCorrected, type Owner5472, type Report } from "./report";

/** 開頭的 BOM 讓 Excel 用 UTF-8 開。 */
export const toCsv = (rows: unknown[][]) => "﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";

export function txnCsvRows(txns: TxnRowData[]): unknown[][] {
  const rows: unknown[][] = [["id", "txn_date", "source_date", "account", "payee", "description", "amount_usd", "category_code", "status", "review_status", "classified_by", "note", "adjusts_txn_id", "receipts"]];
  for (const t of txns) rows.push([t.id, t.txn_date, t.source_date, t.account_name, t.payee_raw, t.description, usd(t.amount_cents), t.category_code, t.status, t.review_status, t.classified_by, t.note, t.adjusts_txn_id, t.receipts]);
  return rows;
}

export function pnlCsvRows(r: Report): unknown[][] {
  const rows: unknown[][] = [["type", "code", "name", "count", "amount_usd"]];
  for (const l of r.income) rows.push(["income", l.code, l.name, l.count, usd(l.cents)]);
  for (const l of r.expenses) rows.push(["expense", l.code, l.name, l.count, usd(l.cents)]);
  rows.push(["total", "", "income", "", usd(r.totals.income_cents)], ["total", "", "expense", "", usd(r.totals.expense_cents)], ["total", "", "net", "", usd(r.totals.net_cents)],
    ["other", "", "capex", "", usd(r.capex_cents)], ["other", "", "transfers_net", "", usd(r.transfer_cents)], ["other", UNCATEGORIZED, "uncategorized", r.uncategorized.count, usd(r.uncategorized.cents)]);
  return rows;
}

export function ownerCsvRows(o: Owner5472): unknown[][] {
  // corrected_from: the 會計科目 it was booked in, for one a 調整 moved since
  const rows: unknown[][] = [["txn_date", "account", "payee", "description", "category_code", "owner_paid", "amount_usd", "id", "corrected_from"]];
  for (const d of o.details) rows.push([d.txn_date, d.account_name, d.payee_raw, d.description, d.category_code, d.owner_paid ? "yes" : "", usd(d.amount_cents), d.id, ownerCorrected(d) ? d.booked_category_code : ""]);
  return rows;
}
