// Three edges the year's report test does not reach: refunds, foreign currency, and the business
// date around daylight-saving changes and the ends of months and years.
//
// Each block opens with the question it answers and where the answer comes from: docs/usage.md,
// docs/ai-guide.md, and migrations/ for the data model. The data goes in through the real entry
// points (a Mercury sync against a fake Mercury API, the owner's changes through
// src/ledger/write.ts, closing through src/ledger/periods.ts), and the expected figures are worked
// out by hand above each block and written as literals. Every amount is in cents unless it is a
// Mercury amount (dollars, as the API sends them); a negative amount is money leaving. Payees and
// amounts are made up.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { lockPeriod } from "../src/ledger/periods";
import { reconcileBalances } from "../src/ledger/reconcile";
import { createManualTxn, updateTxnByUser } from "../src/ledger/write";
import { bizDate, toCents } from "../src/lib/util";
import { buildDashboard } from "../src/reports/dashboard";
import { monthRange } from "../src/reports/period";
import { buildOwner5472, buildReport, type Report } from "../src/reports/report";
import { syncMercury } from "../src/sync/mercury";
import { httpMercury, type MercuryTxn } from "../src/sync/mercury-source";
import { count, db, freshDb, html, one, urlOf } from "./helpers";

const E = { ...env, MERCURY_API_TOKEN: "secret-token:test" };

/** A Mercury transaction as the API sends it, with fields the sync keeps only in raw_json (merchant, currencyExchangeInfo). */
type Raw = MercuryTxn & Record<string, unknown>;

/** What the fake Mercury holds: checking account A1 and, when `credit` is set, credit card C1. Balances in dollars. */
interface Bank {
  checking: number;
  credit?: number;
  txns: Raw[];
}

/** A fake Mercury API over `bank`. Each list returns all of the account's transactions on one page. */
function mercury(bank: Bank): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(urlOf(input));
    const path = url.pathname.replace("/api/v1", "");
    const of = (account: string) => bank.txns.filter((t) => (t.accountId ?? "A1") === account);
    const opened = "2025-06-01T12:00:00Z";
    if (path === "/accounts") {
      return Response.json({ accounts: [{ id: "A1", name: "Mercury Checking", status: "active", type: "mercury", kind: "checking", createdAt: opened, currentBalance: bank.checking, availableBalance: bank.checking }] });
    }
    if (path === "/credit") {
      return Response.json({ accounts: bank.credit === undefined ? [] : [{ id: "C1", status: "active", createdAt: opened, currentBalance: bank.credit, availableBalance: 0 }] });
    }
    if (path === "/treasury") return Response.json({ accounts: [] });
    if (path === "/account/A1/transactions") return Response.json({ transactions: of("A1").slice(Number(url.searchParams.get("offset") ?? 0)) });
    if (path === "/transactions") return Response.json({ transactions: of(url.searchParams.get("accountId") ?? "") });
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
}

const sync = (bank: Bank, today: string) => syncMercury(db(), httpMercury(E, mercury(bank)), today);

/** A Mercury transaction posted at `at` (UTC). A debit card transaction unless `over` says otherwise. */
const posted = (id: string, amount: number, at: string, payee: string, over: Partial<Raw> = {}): Raw => ({
  id, amount, status: "sent", kind: "debitCardTransaction", createdAt: at, postedAt: at, counterpartyName: payee, bankDescription: payee.toUpperCase(), ...over,
});

type Row = { id: string; txn_date: string; source_date: string; status: string; amount_cents: number; raw_json: string };
const txn = async (externalId: string) => (await one<Row>("SELECT id, txn_date, source_date, status, amount_cents, raw_json FROM transactions WHERE external_id = ?", externalId))!;

/** The owner picks the category of a synced transaction (改分類, which also confirms it). */
async function categorize(externalId: string, code: string) {
  await updateTxnByUser(db(), (await txn(externalId)).id, { category_code: code });
}

/** Closes a month as the close page does: today's balance check first, then the lock, which runs the close check. */
async function close(period: string, today: string) {
  await reconcileBalances(db(), today);
  expect((await lockPeriod(db(), period, today)).problems).toEqual([]);
}

const month = (period: string) => buildReport(db(), ...monthRange(period)!);
const year = (y: string) => buildReport(db(), `${y}-01-01`, `${y}-12-31`);
// `+ 0` turns a negative zero into zero: a category that nets to nothing comes back as -0.
const lineCents = (lines: { code: string; cents: number }[]) => Object.fromEntries(lines.map((l) => [l.code, l.cents + 0]));

beforeEach(async () => {
  await freshDb();
  // freshDb adds two bank accounts for other tests; here the sync creates Mercury's own.
  await db().prepare("DELETE FROM money_accounts WHERE source = 'mercury'").run();
});

/**
 * Refunds. What should the ledger do with a vendor's refund?
 *
 * - It is a new transaction from the bank, money in, recorded on its own date like any other; the
 *   charge it refunds is not touched. Reports are computed live from posted transactions
 *   (docs/ai-guide.md), so the refund counts in the month it is dated.
 * - Filed in the category of the expense it refunds, it offsets that category: an expense category
 *   adds up the signed amounts (src/reports/report.ts). 4100 退款與折讓 is for refunds the company
 *   pays its customers (migrations/0002_seed.sql) and is not used here.
 * - A closed month does not change (AGENTS.md rule 2, docs/ai-guide.md). A transaction whose own
 *   date falls in a closed month is recorded on the day it arrives, with its own date kept in
 *   source_date and a warning (docs/usage.md, Bookkeeping rules). An adjustment pair only
 *   moves a closed month's transaction to another category (docs/usage.md), so a refund is never one.
 * - When a vendor refunds the owner's personal card for an expense the owner paid, the owner enters
 *   it on the owner-paid account as money in (the manual form's 收入／退款), in an open month only
 *   (docs/usage.md, Bookkeeping rules).
 *
 * The timeline. Checking account unless noted; everything posts mid-day, so the time zone plays no part.
 *   2026-03-02  Stripe payout                                    +100,000  4000
 *   2026-03-03  Figma                                              -4,500  6200
 *   2026-03-10  Delta Air Lines                                   -38,000  6110
 *   2026-03-12  Anthropic                                         -20,000  6210
 *   2026-03-15  Staples, owner-paid account                       -12,000  6060
 *   2026-03-20  Figma refund: same month                           +4,500  6200
 *   2026-03-25  Northwest Registered Agent                        -12,500  6050
 *   2026-03-30  Delta refund, still pending when March closes     (+38,000, not counted while pending)
 *   2026-04-01  March reconciled and closed
 *   2026-04-02  Registered agent refund: after the close, dated April   +12,500  6050
 *   2026-04-08  Anthropic partial refund: a later month                  +5,000  6210
 *   2026-04-09  Delta refund arrives posted, dated 2026-03-31: late     +38,000  6110
 *   2026-04-10  Staples refunds the owner's card, owner-paid account    +12,000  6060
 *
 * March: income 100,000. Expenses 6200 4,500 - 4,500 = 0; 6210 20,000; 6110 38,000; 6050 12,500;
 *        6060 12,000; total 82,500. Net 17,500.
 * April: income 0. Expenses 6210 -5,000; 6050 -12,500; 6110 -38,000; 6060 -12,000; total -67,500.
 *        Net 67,500.
 * Year:  income 100,000. Expenses 6200 0; 6210 15,000; 6110 0; 6050 0; 6060 0; total 15,000.
 *        Net 85,000 (= 17,500 + 67,500).
 * Checking: 100,000 - 4,500 - 38,000 - 20,000 + 4,500 - 12,500 = 29,500 at the close,
 *           + 12,500 + 5,000 + 38,000 = 85,000 after April.
 * Owner-paid (Form 5472): March 12,000; the year 12,000 - 12,000 = 0.
 */
describe("refunds", () => {
  const march: Raw[] = [
    posted("payout", 1000, "2026-03-02T17:00:00Z", "Stripe", { kind: "externalTransfer" }),
    posted("figma", -45, "2026-03-03T17:00:00Z", "Figma"),
    posted("delta", -380, "2026-03-10T17:00:00Z", "Delta Air Lines"),
    posted("anthropic", -200, "2026-03-12T17:00:00Z", "Anthropic"),
    posted("figma-refund", 45, "2026-03-20T17:00:00Z", "Figma"),
    posted("agent", -125, "2026-03-25T17:00:00Z", "Northwest Registered Agent"),
  ];
  const deltaRefund = posted("delta-refund", 380, "2026-03-30T17:00:00Z", "Delta Air Lines", { status: "pending", postedAt: null });
  let marchAtClose: Report;

  beforeEach(async () => {
    await sync({ checking: 295, txns: [...march, deltaRefund] }, "2026-04-01");
    for (const [ext, code] of [["payout", "4000"], ["figma", "6200"], ["delta", "6110"], ["anthropic", "6210"], ["figma-refund", "6200"], ["agent", "6050"]]) {
      await categorize(ext, code);
    }
    await createManualTxn(db(), { account_id: "owner_paid", txn_date: "2026-03-15", amount_cents: -12000, payee: "Staples", category_code: "6060" }, "2026-03-15");
    await close("2026-03", "2026-04-01");
    marchAtClose = await month("2026-03");

    const april: Raw[] = [
      posted("agent-refund", 125, "2026-04-02T17:00:00Z", "Northwest Registered Agent"),
      posted("anthropic-refund", 50, "2026-04-08T17:00:00Z", "Anthropic"),
      { ...deltaRefund, status: "sent", postedAt: "2026-03-31T17:00:00Z" },
    ];
    await sync({ checking: 850, txns: [...march, ...april] }, "2026-04-09");
    await categorize("agent-refund", "6050");
    await categorize("anthropic-refund", "6210");
    await categorize("delta-refund", "6110");
    await createManualTxn(db(), { account_id: "owner_paid", txn_date: "2026-04-10", amount_cents: 12000, payee: "Staples", category_code: "6060" }, "2026-04-10");
  });

  it("when a refund comes in the same month, then its category nets to zero that month and the month's expenses drop by it", async () => {
    const r = await month("2026-03");

    expect(lineCents(r.expenses)).toEqual({ "6200": 0, "6210": 20000, "6110": 38000, "6050": 12500, "6060": 12000 });
    expect(r.expenses.find((l) => l.code === "6200")!.count).toBe(2);
    expect(r.totals).toEqual({ income_cents: 100000, expense_cents: 82500, net_cents: 17500 });
  });

  it("when a refund comes in a later month, then that month shows it as a negative expense and the year nets it against the charge", async () => {
    const april = await month("2026-04");
    const y = await year("2026");

    expect(lineCents(april.expenses)).toEqual({ "6210": -5000, "6050": -12500, "6110": -38000, "6060": -12000 });
    expect(april.totals).toEqual({ income_cents: 0, expense_cents: -67500, net_cents: 67500 });
    expect(lineCents(y.expenses)).toEqual({ "6200": 0, "6210": 15000, "6110": 0, "6050": 0, "6060": 0 });
    expect(y.totals).toEqual({ income_cents: 100000, expense_cents: 15000, net_cents: 85000 });
  });

  it("when the charge's month was closed before the refund came, then that month keeps its figures and the refund is recorded on its own date", async () => {
    expect(await month("2026-03")).toEqual(marchAtClose);
    expect(await txn("agent-refund")).toMatchObject({ txn_date: "2026-04-02", source_date: "2026-04-02", status: "posted", amount_cents: 12500 });
    // A refund moves money; it is not an adjustment pair.
    expect(await count("transactions WHERE adjusts_txn_id IS NOT NULL")).toBe(0);
  });

  it("when a refund dated inside the closed month arrives late, then it is recorded on the day it arrives with its own date kept, and a warning says so", async () => {
    expect(await txn("delta-refund")).toMatchObject({ txn_date: "2026-04-09", source_date: "2026-03-31", status: "posted", amount_cents: 38000 });
    expect(await count("alerts WHERE kind = 'late_arrival' AND resolved_at IS NULL")).toBe(1);
    const alert = await one<{ message: string }>("SELECT message FROM alerts WHERE kind = 'late_arrival'");
    expect(alert!.message).toContain("2026-03-31");
    expect(alert!.message).toContain("2026-04-09");
  });

  it("when the owner's own card is refunded, then it is money in on the owner-paid account, refused in the closed month, and the Form 5472 summary nets it", async () => {
    await expect(
      createManualTxn(db(), { account_id: "owner_paid", txn_date: "2026-03-28", amount_cents: 500, payee: "Staples", category_code: "6060" }, "2026-04-10"),
    ).rejects.toThrow("2026-03 已關帳");

    expect((await buildOwner5472(db(), ...monthRange("2026-03")!)).owner_paid_cents).toBe(12000);
    const summary = await buildOwner5472(db(), "2026-01-01", "2026-12-31");
    expect(summary).toMatchObject({ owner_paid_cents: 0, contribution_cents: 0, distribution_cents: 0, reimbursement_cents: 0 });
    // The accountant still sees both: what the owner paid and what came back.
    expect(summary.details.map((d) => [d.txn_date, d.amount_cents])).toEqual([["2026-03-15", -12000], ["2026-04-10", 12000]]);
  });

  it("when the overview and the balance check run, then refunds into the bank are cash in and checking agrees with Mercury", async () => {
    const dash = await buildDashboard(db(), "2026-04-30");

    // Cash counts the bank accounts only; income and expenses count every account.
    expect(dash.months.slice(-2)).toEqual([
      { period: "2026-03", cash_in_cents: 104500, cash_out_cents: 75000, income_cents: 100000, expense_cents: 82500 },
      { period: "2026-04", cash_in_cents: 55500, cash_out_cents: 0, income_cents: 0, expense_cents: -67500 },
    ]);
    expect(await reconcileBalances(db(), "2026-04-10")).toMatchObject([{ account_id: "mercury_A1", book_cents: 85000, source_cents: 85000, result: "matched" }]);
  });
});

/**
 * Foreign currency. What does the ledger store for a card or bank transaction made in another
 * currency?
 *
 * docs/usage.md does not say; the data model and the sync do. Mercury accounts are in dollars: a
 * transaction's `amount` is the dollars Mercury charged or credited after its own conversion, and
 * that is what becomes amount_cents (src/sync/mercury.ts). The transactions table has no currency
 * column (migrations/0001_init.sql). The original currency, amount and rate arrive in
 * `currencyExchangeInfo`, and the merchant's currency in `merchant`; they are kept as they came in
 * raw_json and shown on the transaction page under 銀行資料 as 幣別 and 外幣換算
 * (src/sync/mercury-details.ts). The ledger never converts, so nothing multiplies money by a rate:
 * the only floating-point step is reading Mercury's two-decimal dollar figure into cents, and the
 * last test checks that step. The field names follow Mercury's API reference as this repo's other
 * fixtures use them.
 *
 * The timeline (posted mid-day):
 *   2026-05-01  checking  Stripe payout                                  +50,000  4000
 *   2026-05-05  checking  Hetzner Online, EUR 49.90 at 1.0897              -5,438  6200
 *   2026-05-12  card      Sakura Internet, JPY 1,980 at 0.006689           -1,325  6200
 *                         (1,980 × 0.006689 = 13.244…: converting again would give 1,324; Mercury charged $13.25)
 *   2026-05-20  card      Premier Inn London, GBP 80.00 at 1.27           -10,160  6110
 *   2026-06-10  card      Premier Inn London refund, GBP 80.00 at 1.26    +10,080  6110
 *
 * May:  income 50,000. Expenses 6200 5,438 + 1,325 = 6,763; 6110 10,160; total 16,923. Net 33,077.
 * June: expenses 6110 -10,080. Net 10,080.
 * Year: income 50,000. Expenses 6200 6,763; 6110 10,160 - 10,080 = 80 (the pound fell between the
 *       stay and the refund, and the $0.80 stays a travel cost); total 6,843. Net 43,157.
 * Balances: checking 50,000 - 5,438 = 44,562 ($445.62); card -1,325 - 10,160 + 10,080 = -1,405 (-$14.05).
 */
describe("foreign currency", () => {
  const fx = (currency: string, amount: number, rate: number, usd: number) => ({
    merchant: { id: `m-${currency}`, category: "Merchant", currency },
    currencyExchangeInfo: { convertedFromCurrency: currency, convertedToCurrency: "USD", convertedFromAmount: amount, convertedToAmount: usd, exchangeRate: rate, feeAmount: 0 },
  });
  const card = { accountId: "C1", kind: "creditCardTransaction" };

  beforeEach(async () => {
    await sync({
      checking: 445.62,
      credit: -14.05,
      txns: [
        posted("payout", 500, "2026-05-01T17:00:00Z", "Stripe", { kind: "externalTransfer" }),
        posted("hetzner", -54.38, "2026-05-05T17:00:00Z", "Hetzner Online", fx("EUR", 49.9, 1.0897, 54.38)),
        posted("sakura", -13.25, "2026-05-12T17:00:00Z", "Sakura Internet", { ...card, ...fx("JPY", 1980, 0.006689, 13.25) }),
        posted("inn", -101.6, "2026-05-20T17:00:00Z", "Premier Inn London", { ...card, ...fx("GBP", 80, 1.27, 101.6) }),
        posted("inn-refund", 100.8, "2026-06-10T17:00:00Z", "Premier Inn London", { ...card, kind: "creditCardCredit", ...fx("GBP", 80, 1.26, 100.8) }),
      ],
    }, "2026-06-15");
    for (const [ext, code] of [["payout", "4000"], ["hetzner", "6200"], ["sakura", "6200"], ["inn", "6110"], ["inn-refund", "6110"]]) await categorize(ext, code);
  });

  it("when Mercury sends a purchase made in another currency, then amount_cents is the dollars Mercury charged, as an integer", async () => {
    expect((await txn("hetzner")).amount_cents).toBe(-5438);
    // Not 1,324: the ledger takes Mercury's dollar figure and never converts again.
    expect((await txn("sakura")).amount_cents).toBe(-1325);
    expect((await txn("inn")).amount_cents).toBe(-10160);
    expect((await txn("inn-refund")).amount_cents).toBe(10080);
    // Stored as SQLite integers, so every sum in the reports is exact.
    expect(await count("transactions WHERE typeof(amount_cents) != 'integer'")).toBe(0);
  });

  it("when a foreign-currency transaction is opened, then its page shows the original currency, amount and rate as Mercury sent them", async () => {
    const t = await txn("hetzner");
    expect(JSON.parse(t.raw_json).currencyExchangeInfo).toEqual(fx("EUR", 49.9, 1.0897, 54.38).currencyExchangeInfo);

    const page = await html(`/transactions/${t.id}`);
    expect(page).toContain("幣別");
    expect(page).toContain("外幣換算");
    expect(page).toContain("convertedFromCurrency: EUR");
    expect(page).toContain("convertedFromAmount: 49.9");
    expect(page).toContain("exchangeRate: 1.0897");
  });

  it("when the months and the year are reported, then they add the dollar amounts, and a refund at another rate leaves the difference in its category", async () => {
    const may = await month("2026-05");
    const june = await month("2026-06");
    const y = await year("2026");

    expect(lineCents(may.expenses)).toEqual({ "6200": 6763, "6110": 10160 });
    expect(may.totals).toEqual({ income_cents: 50000, expense_cents: 16923, net_cents: 33077 });
    expect(lineCents(june.expenses)).toEqual({ "6110": -10080 });
    expect(june.totals).toEqual({ income_cents: 0, expense_cents: -10080, net_cents: 10080 });
    expect(lineCents(y.expenses)).toEqual({ "6200": 6763, "6110": 80 });
    expect(y.totals).toEqual({ income_cents: 50000, expense_cents: 6843, net_cents: 43157 });
  });

  it("when the balances are checked, then the books agree with Mercury's dollar balances to the cent", async () => {
    const rows = await reconcileBalances(db(), "2026-06-15");

    expect(Object.fromEntries(rows.map((r) => [r.account_id, [r.book_cents, r.source_cents, r.result]]))).toEqual({
      mercury_A1: [44562, 44562, "matched"],
      mercury_C1: [-1405, -1405, "matched"],
    });
  });

  it("when Mercury sends any two-decimal dollar amount, then it becomes exactly that many cents", () => {
    // JSON numbers are binary floating point (0.29 arrives as 0.28999…), so read each amount the
    // way the sync does, from JSON text. Every cent from -$1,000.00 to $1,000.00, then every cent
    // ending on dollar figures up to a billion.
    const text = (cents: number) => {
      const abs = Math.abs(cents);
      return `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
    };
    const wrong: string[] = [];
    const check = (cents: number) => {
      if (toCents(JSON.parse(text(cents))) !== cents) wrong.push(text(cents));
    };
    for (let cents = -100000; cents <= 100000; cents++) check(cents);
    for (const dollars of [9999, 12345, 99999, 123456, 999999, 1234567, 9999999, 123456789, 999999999]) {
      for (let c = 0; c < 100; c++) {
        check(dollars * 100 + c);
        check(-(dollars * 100 + c));
      }
    }

    expect(wrong).toEqual([]);
  });
});

/**
 * Business dates. Which day, month and year does a transaction land in?
 *
 * migrations/0001_init.sql: txn_date is the booking date in Wyoming time, and reports and closing
 * go by it; the settings page says every date on screen is Wyoming time (MT). Wyoming keeps
 * Mountain Time with daylight saving: UTC-7 in winter (MST), UTC-6 in summer (MDT). A Mercury
 * transaction is dated by the Mountain-time day of the moment Mercury posted it, or created it
 * while it is pending (src/sync/mercury.ts, bizDate in src/lib/util.ts). So a report's month or
 * year is a Mountain-time month or year, never a UTC one. In 2026 the clocks go forward on 8 March
 * (02:00 MST becomes 03:00 MDT: a 23-hour day) and back on 1 November (02:00 MDT becomes 01:00 MST:
 * a 25-hour day, and the first of a month).
 *
 * Checking account; posting times in UTC, with the Mountain time:
 *   2026-01-01T06:59:59Z  2025-12-31 23:59:59 MST  owner wire  +500,000  3000  → 2025
 *   2026-01-01T07:00:00Z  2026-01-01 00:00:00 MST  owner wire  +100,000  3000  → 2026
 *   2026-03-08T08:30:00Z  2026-03-08 01:30 MST     payout        +1,001  4000  → 8 March
 *   2026-03-09T05:30:00Z  2026-03-08 23:30 MDT     payout        +1,002  4000  → 8 March
 *   2026-03-09T06:30:00Z  2026-03-09 00:30 MDT     payout        +1,004  4000  → 9 March (on MST all year: 8 March)
 *   2026-07-01T05:59:59Z  2026-06-30 23:59:59 MDT  payout       +20,000  4000  → June
 *   2026-07-01T06:00:00Z  2026-07-01 00:00:00 MDT  payout       +30,000  4000  → July
 *   2026-11-01T05:30:00Z  2026-10-31 23:30 MDT     payout        +2,001  4000  → October (in UTC: November)
 *   2026-11-01T06:30:00Z  2026-11-01 00:30 MDT     payout        +2,002  4000  → November (on MST all year: October)
 *   2026-11-01T07:30:00Z  2026-11-01 01:30 MDT     payout        +2,004  4000  → 1 November, the first 01:30
 *   2026-11-01T08:30:00Z  2026-11-01 01:30 MST     payout        +2,008  4000  → 1 November, the second 01:30
 *   2026-11-02T06:30:00Z  2026-11-01 23:30 MST     payout        +2,016  4000  → 1 November (on MDT all year: 2 November)
 *   2026-11-02T07:00:00Z  2026-11-02 00:00:00 MST  payout        +2,032  4000  → 2 November
 *
 * 2025: no income; contributions 500,000.
 * 2026: income 1,001 + 1,002 + 1,004 + 20,000 + 30,000 + 2,001 + 2,002 + 2,004 + 2,008 + 2,016
 *       + 2,032 = 65,070; contributions 100,000.
 * 8 March 2,003; 9 March 1,004. June 20,000; July 30,000. October 2,001; November 10,062, of which
 * 1 November 8,030.
 */
describe("business dates", () => {
  describe("on the edges of days, months and the year", () => {
    const owner = { kind: "incomingInternationalWire" };
    const payout = { kind: "externalTransfer" };
    const txns: Raw[] = [
      posted("eve", 5000, "2026-01-01T06:59:59Z", "Alex Example", owner),
      posted("new-year", 1000, "2026-01-01T07:00:00Z", "Alex Example", owner),
      posted("spring-a", 10.01, "2026-03-08T08:30:00Z", "Stripe", payout),
      posted("spring-b", 10.02, "2026-03-09T05:30:00Z", "Stripe", payout),
      posted("spring-c", 10.04, "2026-03-09T06:30:00Z", "Stripe", payout),
      posted("june-last", 200, "2026-07-01T05:59:59Z", "Stripe", payout),
      posted("july-first", 300, "2026-07-01T06:00:00Z", "Stripe", payout),
      posted("fall-a", 20.01, "2026-11-01T05:30:00Z", "Stripe", payout),
      posted("fall-b", 20.02, "2026-11-01T06:30:00Z", "Stripe", payout),
      posted("fall-c", 20.04, "2026-11-01T07:30:00Z", "Stripe", payout),
      posted("fall-d", 20.08, "2026-11-01T08:30:00Z", "Stripe", payout),
      posted("fall-e", 20.16, "2026-11-02T06:30:00Z", "Stripe", payout),
      posted("fall-f", 20.32, "2026-11-02T07:00:00Z", "Stripe", payout),
    ];

    beforeEach(async () => {
      await sync({ checking: 6650.7, txns }, "2026-11-03");
      for (const t of txns) await categorize(t.id, t.counterpartyName === "Alex Example" ? "3000" : "4000");
    });

    it("when Mercury posts a transaction, then it is dated by the Mountain-time day of the posting, daylight saving included", async () => {
      const dates: Record<string, string> = {};
      for (const t of txns) dates[t.id] = (await txn(t.id)).txn_date;

      expect(dates).toEqual({
        eve: "2025-12-31",
        "new-year": "2026-01-01",
        "spring-a": "2026-03-08",
        "spring-b": "2026-03-08",
        "spring-c": "2026-03-09",
        "june-last": "2026-06-30",
        "july-first": "2026-07-01",
        "fall-a": "2026-10-31",
        "fall-b": "2026-11-01",
        "fall-c": "2026-11-01",
        "fall-d": "2026-11-01",
        "fall-e": "2026-11-01",
        "fall-f": "2026-11-02",
      });
    });

    it("when days and months are reported, then they are Mountain-time days and months: the 23-hour and the 25-hour day each count once, whole", async () => {
      const income = async (from: string, to = from) => (await buildReport(db(), from, to)).totals.income_cents;

      expect(await income("2026-03-08")).toBe(2003);
      expect(await income("2026-03-09")).toBe(1004);
      expect(await income("2026-11-01")).toBe(8030);
      expect((await month("2026-06")).totals.income_cents).toBe(20000);
      expect((await month("2026-07")).totals.income_cents).toBe(30000);
      expect((await month("2026-10")).totals.income_cents).toBe(2001);
      expect((await month("2026-11")).totals.income_cents).toBe(10062);
    });

    it("when the year is reported, then the last second of 31 December Mountain time is in it and the first second of 1 January is not, in the report and the Form 5472 summary", async () => {
      expect((await year("2025")).totals).toEqual({ income_cents: 0, expense_cents: 0, net_cents: 0 });
      expect((await year("2026")).totals).toEqual({ income_cents: 65070, expense_cents: 0, net_cents: 65070 });
      expect(await buildOwner5472(db(), "2025-01-01", "2025-12-31")).toMatchObject({ contribution_cents: 500000, details: [{ txn_date: "2025-12-31" }] });
      expect(await buildOwner5472(db(), "2026-01-01", "2026-12-31")).toMatchObject({ contribution_cents: 100000, details: [{ txn_date: "2026-01-01" }] });
    });
  });

  it("when a payment created just before midnight on a month's last day posts the next morning, then it moves to the posting day, and closing the first month in between does not make it late", async () => {
    // Created 2026-03-31 23:00 MDT, posted 2026-04-01 09:00 MDT.
    const pending = posted("payout", 40, "2026-04-01T05:00:00Z", "Stripe", { kind: "externalTransfer", status: "pending", postedAt: null });
    await sync({ checking: 0, txns: [pending] }, "2026-03-31");
    expect(await txn("payout")).toMatchObject({ txn_date: "2026-03-31", status: "pending" });
    await close("2026-03", "2026-04-01");

    await sync({ checking: 40, txns: [{ ...pending, status: "sent", postedAt: "2026-04-01T15:00:00Z" }] }, "2026-04-02");
    await categorize("payout", "4000");

    expect(await txn("payout")).toMatchObject({ txn_date: "2026-04-01", source_date: "2026-04-01", status: "posted" });
    expect(await count("alerts WHERE kind = 'late_arrival'")).toBe(0);
    expect((await month("2026-03")).totals.income_cents).toBe(0);
    expect((await month("2026-04")).totals.income_cents).toBe(4000);
  });

  it("when a transaction from the year's last minutes arrives after December was closed, then it is recorded in the new year with its own date kept", async () => {
    // The owner's wire: created 2025-12-31 23:50 MST and still pending when December is closed on
    // 2 January; on 3 January Mercury reports it posted at that same moment.
    const wire = posted("wire", 2500, "2026-01-01T06:50:00Z", "Alex Example", { kind: "incomingInternationalWire", status: "pending", postedAt: null });
    const december = posted("payout", 700, "2025-12-15T17:00:00Z", "Stripe", { kind: "externalTransfer" });
    await sync({ checking: 700, txns: [december, wire] }, "2026-01-02");
    await categorize("payout", "4000");
    await close("2025-12", "2026-01-02");

    await sync({ checking: 3200, txns: [december, { ...wire, status: "sent", postedAt: "2026-01-01T06:50:00Z" }] }, "2026-01-03");
    await categorize("wire", "3000");

    expect(await txn("wire")).toMatchObject({ txn_date: "2026-01-03", source_date: "2025-12-31", status: "posted" });
    expect(await count("alerts WHERE kind = 'late_arrival' AND resolved_at IS NULL")).toBe(1);
    expect((await year("2025")).totals.income_cents).toBe(70000);
    expect((await buildOwner5472(db(), "2025-01-01", "2025-12-31")).contribution_cents).toBe(0);
    expect((await buildOwner5472(db(), "2026-01-01", "2026-12-31")).contribution_cents).toBe(250000);
  });

  it("when the owner acts late in the evening, then 'today' is still the Mountain-time day, so a late arrival or an adjustment recorded today stays in that month and year", () => {
    // 2026-12-31 23:30 MST and 2026-06-30 23:30 MDT.
    expect(bizDate(new Date("2027-01-01T06:30:00Z"))).toBe("2026-12-31");
    expect(bizDate(new Date("2026-07-01T05:30:00Z"))).toBe("2026-06-30");
  });
});
