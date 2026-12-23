// A whole made-up year, with the expected figures worked out by hand below and written as
// literals: the report is what goes to the accountant, so the test must not recompute it the
// way the code does. Every amount is in cents; a negative amount is money leaving.
import { beforeEach, describe, expect, it } from "vitest";
import { correctCategory, createManualTxn, updateTxnByUser, upsertSourceTxn } from "../src/ledger/write";
import { monthRange } from "../src/reports/period";
import { buildOwner5472, buildReport } from "../src/reports/report";
import { db, freshDb, lock, src } from "./helpers";

async function add(over: Parameters<typeof src>[0], code: string) {
  const r = await upsertSourceTxn(db(), src(over));
  await updateTxnByUser(db(), r.id, { category_code: code });
  return r.id;
}

/**
 * Income 4000: 100 + 500,000 + 750,000 + 300,000 + 200 = 1,550,300
 *        4100: -25,000        4900: 1,234 + 2,345 = 3,579        4960: 500
 *        total 1,529,379
 * Expenses 6200: 12 × 4,900 - 4,900 vendor refund + 1,298 paid by the owner = 55,198
 *          6210: 20,000 + 35,000 = 55,000    6050: 30,000 (moved there by an adjustment)
 *          6100: 6,200    6910: 2,500    6990: 0 (the adjustment took it back out)
 *          total 148,898
 * Net 1,529,379 - 148,898 = 1,380,481
 */
async function recordTheYear() {
  // Income, including the first and the last day of the year.
  await add({ amount_cents: 100, date: "2026-01-01" }, "4000");
  await add({ amount_cents: 500000, date: "2026-01-15", payee_raw: "Stripe payout" }, "4000");
  await add({ amount_cents: 750000, date: "2026-06-15", payee_raw: "Stripe payout" }, "4000");
  await add({ amount_cents: 300000, date: "2026-12-20", payee_raw: "Stripe payout" }, "4000");
  await add({ amount_cents: 200, date: "2026-12-31" }, "4000");
  await add({ amount_cents: -25000, date: "2026-07-02", payee_raw: "Customer refund" }, "4100");
  await add({ account_id: "sav", amount_cents: 1234, date: "2026-03-31", payee_raw: "Interest" }, "4900");
  await add({ account_id: "sav", amount_cents: 2345, date: "2026-09-30", payee_raw: "Interest" }, "4900");
  await add({ amount_cents: 500, date: "2026-05-05", payee_raw: "Cashback" }, "4960");

  // Expenses: a subscription every month, one vendor refund, two AI bills, fees.
  for (let month = 1; month <= 12; month++) {
    await add({ amount_cents: -4900, date: `2026-${String(month).padStart(2, "0")}-10`, payee_raw: "Notion" }, "6200");
  }
  await add({ amount_cents: 4900, date: "2026-08-20", payee_raw: "Notion" }, "6200");
  await add({ amount_cents: -20000, date: "2026-02-03", payee_raw: "Anthropic" }, "6210");
  await add({ amount_cents: -35000, date: "2026-10-03", payee_raw: "Anthropic" }, "6210");
  await add({ amount_cents: -6200, date: "2026-11-01", payee_raw: "Wyoming Secretary of State" }, "6100");
  await add({ amount_cents: -2500, date: "2026-06-16", payee_raw: "Wire fee" }, "6910");
  // Filed under "other" in April, the month is closed, then moved to legal by an adjustment in May.
  const legal = await add({ amount_cents: -30000, date: "2026-04-10", payee_raw: "Northwest Registered Agent" }, "6990");
  await lock("2026-04");
  await correctCategory(db(), legal, { category_code: "6050", reason: "It is the registered agent's fee" }, { today: "2026-05-02" });

  // Not profit and loss: equipment, transfers between the company's own accounts.
  await add({ amount_cents: -249900, date: "2026-03-12", payee_raw: "Apple" }, "1500");
  await add({ account_id: "chk", amount_cents: -400000, date: "2026-02-01" }, "8000");
  await add({ account_id: "sav", amount_cents: 400000, date: "2026-02-02" }, "8000");
  // Leaves on the last day of the year, arrives in the next one.
  await add({ account_id: "chk", amount_cents: -100000, date: "2026-12-31" }, "8000");
  await add({ account_id: "sav", amount_cents: 100000, date: "2027-01-02" }, "8000");

  // The owner: contribution, two distributions, a loan in and part of it back, an expense paid
  // personally and its repayment.
  await add({ amount_cents: 1000000, date: "2026-01-02" }, "3000");
  await add({ amount_cents: -300000, date: "2026-07-15" }, "3100");
  await add({ amount_cents: -200000, date: "2026-12-15" }, "3100");
  await add({ amount_cents: 50000, date: "2026-03-01" }, "3200");
  await add({ amount_cents: -20000, date: "2026-09-01" }, "3200");
  await createManualTxn(db(), { account_id: "owner_paid", txn_date: "2026-05-20", amount_cents: -1298, payee: "Namecheap", category_code: "6200" }, "2026-05-21");
  await add({ amount_cents: -1298, date: "2026-06-01" }, "3300");

  // What must not count: pending, void, not yet categorized, and the days either side of the year.
  await upsertSourceTxn(db(), src({ amount_cents: -999999, date: "2026-08-01", status: "pending" }));
  await upsertSourceTxn(db(), src({ amount_cents: -888888, date: "2026-08-02", status: "void" }));
  await upsertSourceTxn(db(), src({ amount_cents: -4321, date: "2026-10-10" }));
  await add({ amount_cents: 111111, date: "2025-12-31" }, "4000");
  await add({ amount_cents: 222222, date: "2027-01-01" }, "4000");
}

const YEAR = ["2026-01-01", "2026-12-31"] as const;
// `+ 0` turns a negative zero into zero: a category that nets to nothing comes back as -0, which
// prints as 0.00 everywhere but is not equal to 0 for `toEqual`.
const lineCents = (lines: { code: string; cents: number }[]) => Object.fromEntries(lines.map((l) => [l.code, l.cents + 0]));

beforeEach(async () => {
  await freshDb();
  await recordTheYear();
});

describe("a whole year's report", () => {
  it("when the year is reported, then income, expenses and net are the hand-worked totals", async () => {
    const report = await buildReport(db(), ...YEAR);

    expect(report.totals).toEqual({ income_cents: 1529379, expense_cents: 148898, net_cents: 1380481 });
    expect(lineCents(report.income)).toEqual({ "4000": 1550300, "4100": -25000, "4900": 3579, "4960": 500 });
    expect(lineCents(report.expenses)).toEqual({ "6200": 55198, "6210": 55000, "6050": 30000, "6100": 6200, "6910": 2500, "6990": 0 });
  });

  it("when the year is reported, then equipment and transfers stay out of profit and loss", async () => {
    const report = await buildReport(db(), ...YEAR);

    expect(report.capex_cents).toBe(249900);
    // The February pair cancels; the December transfer's other half lands in the next year.
    expect(report.transfer_cents).toBe(-100000);
  });

  it("when the year is reported, then pending, void and out-of-year transactions are left out and the uncategorized one is listed apart", async () => {
    const report = await buildReport(db(), ...YEAR);

    expect(report.uncategorized).toEqual({ count: 1, cents: -4321 });
    expect(report.totals.income_cents + report.totals.expense_cents).toBe(1529379 + 148898);
  });

  it("when the first quarter is reported, then only its own transactions count", async () => {
    // Income 100 + 500,000 + 1,234; expenses 3 × 4,900 + 20,000.
    const report = await buildReport(db(), "2026-01-01", "2026-03-31");

    expect(report.totals).toEqual({ income_cents: 501334, expense_cents: 34700, net_cents: 466634 });
    expect(report.capex_cents).toBe(249900);
    expect(report.transfer_cents).toBe(0);
  });

  it("when each month is reported on its own, then the twelve nets add up to the year's", async () => {
    let sum = 0;
    for (let month = 1; month <= 12; month++) {
      const [from, to] = monthRange(`2026-${String(month).padStart(2, "0")}`)!;
      sum += (await buildReport(db(), from, to)).totals.net_cents;
    }

    expect(sum).toBe(1380481);
  });

  it("when an expense in a closed month is adjusted, then it moves category in the month of the adjustment and April keeps its figures", async () => {
    const april = await buildReport(db(), "2026-04-01", "2026-04-30");
    const may = await buildReport(db(), "2026-05-01", "2026-05-31");

    // April still shows the fee under "other", as it was closed.
    expect(lineCents(april.expenses)).toEqual({ "6200": 4900, "6990": 30000 });
    // May takes it out of "other" and puts it under legal, on top of May's own 4,900 + 1,298.
    expect(lineCents(may.expenses)).toEqual({ "6200": 6198, "6050": 30000, "6990": -30000 });
    expect(may.totals.expense_cents).toBe(6198);
  });
});

describe("a whole year's Form 5472 summary", () => {
  it("when the year is summarized, then each kind of dealing with the owner has its hand-worked total", async () => {
    const summary = await buildOwner5472(db(), ...YEAR);

    expect(summary).toMatchObject({
      contribution_cents: 1000000,
      distribution_cents: 500000,
      loan_in_cents: 50000,
      loan_out_cents: 20000,
      owner_paid_cents: 1298,
      reimbursement_cents: 1298,
    });
    expect(summary.details).toHaveLength(7);
  });

  it("when the year is summarized, then ordinary income and expenses are not in the details", async () => {
    const summary = await buildOwner5472(db(), ...YEAR);

    expect(summary.details.map((d) => d.category_code).sort()).toEqual(["3000", "3100", "3100", "3200", "3200", "3300", "6200"]);
  });
});
