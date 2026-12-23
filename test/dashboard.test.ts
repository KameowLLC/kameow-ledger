import { beforeEach, describe, expect, it } from "vitest";
import { upsertSourceTxn } from "../src/ledger/write";
import { monthEnd, shiftPeriod } from "../src/lib/util";
import { buildDashboard } from "../src/reports/dashboard";
import { categorise, db, freshDb, src } from "./helpers";

beforeEach(freshDb);

const add = async (date: string, amount_cents: number, code: string, account_id = "chk") => {
  const t = await upsertSourceTxn(db(), src({ date, amount_cents, account_id }));
  await categorise(t.id, code, { review: "needs_review" });
};

describe("總覽數字", () => {
  it("月份推算會跨年", () => {
    expect(shiftPeriod("2026-01", -1)).toBe("2025-12");
    expect(shiftPeriod("2026-11", 3)).toBe("2027-02");
    expect(shiftPeriod("2026-03", -15)).toBe("2024-12");
    expect(monthEnd("2024-02")).toBe("2024-02-29");
  });

  it("每月現金流不含內部轉帳，收入費用照分類算，月均淨流出只看完整月份", async () => {
    await add("2026-08-03", 1_000_00, "4000");
    await add("2026-08-10", -400_00, "6200");
    await add("2026-08-12", -500_00, "8000"); // 內部轉帳：不算現金流
    await add("2026-08-12", 500_00, "8000", "sav");
    await add("2026-09-05", -900_00, "6030");
    await add("2026-10-05", -200_00, "6200");
    await add("2026-11-02", 300_00, "4000");
    await add("2026-11-03", -50_00, "6200");

    const d = await buildDashboard(db(), "2026-11-11");
    expect(d.months.map((m) => m.period)).toEqual(["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
    expect(d.months[2]).toMatchObject({ cash_in_cents: 1_000_00, cash_out_cents: 400_00, income_cents: 1_000_00, expense_cents: 400_00 });
    expect(d.current).toMatchObject({ period: "2026-11", cash_in_cents: 300_00, cash_out_cents: 50_00 });
    // 8 月淨流入 600、9 月淨流出 900、10 月淨流出 200 → 平均 (−600 + 900 + 200) / 3
    expect(d.burn_months).toBe(3);
    expect(d.burn_cents).toBe(Math.round(500_00 / 3));
  });

  it("開戶前的空白月份不算進月均，淨流入時沒有月均淨流出", async () => {
    await add("2026-10-05", 1_000_00, "4000");
    const d = await buildDashboard(db(), "2026-11-11");
    expect(d.burn_months).toBe(1);
    expect(d.burn_cents).toBeNull();
    expect((await buildDashboard(db(), "2026-11-11")).months).toHaveLength(6);
  });
});
