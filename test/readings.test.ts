// The two readings of the books (src/ledger/readings.ts), through what reads them. Every case is a 交易 of a closed month
// that a 調整 moved to another 會計科目 later. What the P&L shows of it is as booked; everything that asks what happened
// counts the 交易 once, on its own date, where it is filed now (ADR 0013).
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { checkClose } from "../src/ledger/periods";
import { countTxns, listTxns } from "../src/ledger/query";
import { asBooked, countedNow } from "../src/ledger/readings";
import { correctCategory, createManualTxn, updateTxnByUser, upsertSourceTxn } from "../src/ledger/write";
import { ownerCsvRows } from "../src/reports/csv";
import { buildDashboard } from "../src/reports/dashboard";
import { buildOwner5472, buildReport } from "../src/reports/report";
import { bankReports, db, freshDb, html, lock, src } from "./helpers";

beforeEach(freshDb);

/** A 交易 the owner filed under `from`, its month closed, then moved to `to` by a 調整 on `today`. */
async function corrected(over: Parameters<typeof src>[0], from: string, to: string, today = "2026-04-02") {
  const { id } = await upsertSourceTxn(db(), src({ date: "2026-03-05", ...over }));
  await updateTxnByUser(db(), id, { category_code: from });
  await lock(over!.date?.slice(0, 7) ?? "2026-03");
  await correctCategory(db(), id, { category_code: to, reason: "Filed under the wrong one" }, { today });
  return id;
}

describe("the P&L reads the books as booked", () => {
  it("keeps the closed month and shows the 調整 in the month it was made", async () => {
    await corrected({ amount_cents: -4900 }, "6200", "6210");
    const lines = async (from: string, to: string) => (await buildReport(db(), from, to)).expenses.map((l) => [l.code, l.cents] as const).sort(([a], [b]) => a.localeCompare(b));
    expect(await lines("2026-03-01", "2026-03-31")).toEqual([["6200", 4900]]);
    expect(await lines("2026-04-01", "2026-04-30")).toEqual([["6200", -4900], ["6210", 4900]]);
  });
});

describe("股東往來 counts a corrected 交易 once, in its own year, where it is filed now", () => {
  const summary = async (year: string) => {
    const { details, from: _from, to: _to, ...lines } = await buildOwner5472(db(), `${year}-01-01`, `${year}-12-31`);
    return { ...Object.fromEntries(Object.entries(lines).filter(([, cents]) => cents)), details: details.map((d) => [d.txn_date, d.category_code, d.booked_category_code, d.amount_cents]) };
  };

  it.each([
    ["a loan that was a contribution", { amount_cents: 500000 }, "3200", "3000", { contribution_cents: 500000 }],
    ["a loan paid back that was a distribution", { amount_cents: -200000 }, "3200", "3100", { distribution_cents: 200000 }],
    ["income that was a contribution", { amount_cents: 500000 }, "4000", "3000", { contribution_cents: 500000 }],
  ])("%s", async (_what, over, from, to, lines) => {
    await corrected(over, from, to);
    expect(await summary("2026")).toEqual({ ...lines, details: [["2026-03-05", to, from, over.amount_cents]] });
  });

  it("a distribution that was a salary is no longer one", async () => {
    await corrected({ amount_cents: -200000 }, "3100", "6010");
    expect(await summary("2026")).toEqual({ details: [] });
  });

  it("a 調整 made the year after belongs to the year of the 交易", async () => {
    await corrected({ date: "2025-12-20", amount_cents: 500000 }, "3200", "3000", "2026-02-03");
    expect(await summary("2025")).toEqual({ contribution_cents: 500000, details: [["2025-12-20", "3000", "3200", 500000]] });
    expect(await summary("2026")).toEqual({ details: [] });
  });

  it("a 股東代墊 moved to another expense is one 股東代墊", async () => {
    const t = await createManualTxn(db(), { account_id: "owner_paid", txn_date: "2026-03-05", amount_cents: -1298, payee: "Example Hosting", category_code: "6200" }, "2026-03-06");
    await lock("2026-03");
    await correctCategory(db(), t.id, { category_code: "6210", reason: "AI" }, { today: "2026-04-02" });
    expect(await summary("2026")).toEqual({ owner_paid_cents: 1298, details: [["2026-03-05", "6210", "6200", -1298]] });
  });

  it("the page and the CSV say what a corrected one was booked as", async () => {
    await corrected({ amount_cents: 500000, payee_raw: "Example Owner" }, "3200", "3000");
    const [head, row] = ownerCsvRows(await buildOwner5472(db(), "2026-01-01", "2026-12-31"));
    expect(Object.fromEntries(head.map((k, i) => [k, row[i]]))).toMatchObject({ category_code: "3000", corrected_from: "3200", amount_usd: "5000.00" });
    expect(await html("/reports?year=2026&month=all")).toContain("其中 1 筆用調整更正過");
  });
});

describe("the cash flow counts money, not 調整", () => {
  const flows = async (today: string) => Object.fromEntries((await buildDashboard(db(), today)).months.map((m) => [m.period, [m.cash_in_cents, m.cash_out_cents]]));

  it("an expense moved to another expense went out once, in its own month", async () => {
    await corrected({ amount_cents: -4900 }, "6200", "6210");
    expect(await flows("2026-04-20")).toMatchObject({ "2026-03": [0, 4900], "2026-04": [0, 0] });
  });

  it("income that was the company's own transfer is no cash flow, and not money out either", async () => {
    await corrected({ amount_cents: 100000 }, "4000", "8000");
    expect(await flows("2026-04-20")).toMatchObject({ "2026-03": [0, 0], "2026-04": [0, 0] });
    const d = await buildDashboard(db(), "2026-05-20");
    expect([d.burn_cents, d.burn_months]).toEqual([null, 0]);
  });

  it("a transfer that was a payment is cash out, in its own month", async () => {
    await corrected({ amount_cents: -30000 }, "8000", "6050");
    expect(await flows("2026-04-20")).toMatchObject({ "2026-03": [0, 30000], "2026-04": [0, 0] });
  });

  it("income and expenses beside it are the P&L's, as booked", async () => {
    await corrected({ amount_cents: 100000 }, "4000", "8000");
    const { months } = await buildDashboard(db(), "2026-04-20");
    expect(months.slice(-2).map((m) => m.income_cents)).toEqual([100000, -100000]);
  });
});

describe("the 交易 list", () => {
  it("counts money in and out once, and a 調整 apart", async () => {
    await corrected({ amount_cents: -4900 }, "6200", "6210");
    expect((await listTxns(db(), {})).totals).toEqual({ n: 3, inflow: 0, outflow: -4900, adjustments: 0 });
    // Opened from a line of the P&L, the list still adds up to that line
    expect((await listTxns(db(), { category: "6210", from: "2026-04-01", to: "2026-04-30" })).totals).toEqual({ n: 1, inflow: 0, outflow: 0, adjustments: -4900 });
    expect(await html("/transactions?category=6210&from=2026-04-01&to=2026-04-30")).toContain("流入 $0.00、流出 $0.00、調整 -$49.00、淨額 -$49.00");
    expect(await html("/transactions")).toContain("流入 $0.00、流出 -$49.00、淨額 -$49.00");
  });

  it("沒有收據 lists the 交易, not its 調整", async () => {
    const id = await corrected({ amount_cents: -4900 }, "6200", "6210");
    expect((await listTxns(db(), { receipt: "missing", direction: "out" })).rows.map((t) => t.id)).toEqual([id]);
    expect(await countTxns(db(), { receipt: "missing" })).toBe(1);
  });
});

describe("the close check", () => {
  it("does not count a 調整's rows as 待分類: they cannot be filed, only adjusted again", async () => {
    // A 調整 to 待分類 cannot be recorded any more; one an earlier version recorded is still there
    const { id } = await upsertSourceTxn(db(), src({ date: "2026-03-05", amount_cents: -4900 }));
    await updateTxnByUser(db(), id, { category_code: "6200" });
    await lock("2026-03");
    const row = (rowId: string, cents: number, code: string) =>
      db().prepare(`INSERT INTO transactions (id, account_id, source, txn_date, source_date, amount_cents, category_code, status, review_status, classified_by, adjusts_txn_id, created_at, updated_at, updated_by)
        VALUES (?, 'chk', 'manual', '2026-04-02', '2026-04-02', ?, ?, 'posted', 'confirmed', 'user', ?, 'x', 'x', 'user')`).bind(rowId, cents, code, id);
    await db().batch([row("a1", 4900, "6200"), row("a2", -4900, "9999")]);
    await bankReports("chk", -4900);
    await bankReports("sav", 0);
    expect((await checkClose(db(), "2026-04", "2026-05-02")).problems).toEqual([]);
  });
});

describe("the readings themselves", () => {
  it("as it counts now has every column of a 交易, but for the two that are the same on all of them", async () => {
    const columns = async (from: string) => Object.keys((await db().prepare(`SELECT * FROM ${from} LIMIT 1`).first<Record<string, unknown>>())!).sort();
    await corrected({ amount_cents: -4900 }, "6200", "6210");
    const all = await columns("transactions t");
    expect(await columns(asBooked("t"))).toEqual(all);
    expect(await columns(countedNow("t"))).toEqual([...all.filter((c) => c !== "status" && c !== "adjusts_txn_id"), "booked_category_code"].sort());
  });

  it("no other module says which rows are a 調整's own", () => {
    const sources = import.meta.glob("../src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true });
    const say = Object.entries(sources).filter(([, code]) => /adjusts_txn_id IS (NOT )?NULL/.test(code)).map(([path]) => path);
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    expect(say).toEqual(["../src/ledger/readings.ts"]);
  });
});

// Used so a reader's plan stays an indexed one: the readings are plain subqueries SQLite folds into the reader's query
it("a reading does not read the whole table when the reader names an account and a day", async () => {
  const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN SELECT COUNT(*) FROM ${countedNow("h")} WHERE h.account_id = ? AND h.txn_date >= ?`).bind("chk", "2026-01-01").all<{ detail: string }>();
  expect(plan.results.map((r) => r.detail).join("\n")).toContain("USING INDEX ix_txn_acct");
});
