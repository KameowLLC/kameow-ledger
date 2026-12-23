import { describe, expect, it } from "vitest";
import { addMonths } from "../src/deadlines";
import { monthsBetween } from "../src/ledger/periods";
import { monthEnd, monthStart } from "../src/lib/util";
import { monthRange, monthReportLink, periodPicker, presetRange, rangeChoice, reportLink, reportRange } from "../src/reports/period";

const TODAY = "2026-11-12";

describe("報表期間", () => {
  it.each([
    [{}, ["2026-01-01", TODAY]], // 沒給：今年至今
    [{ year: "2026", month: "02" }, ["2026-02-01", "2026-02-28"]],
    [{ year: "2024", month: "02" }, ["2024-02-01", "2024-02-29"]], // 閏年
    [{ year: "2025", month: "12" }, ["2025-12-01", "2025-12-31"]],
    [{ year: "2026", month: "all" }, ["2026-01-01", "2026-12-31"]],
    [{ year: "2026" }, ["2026-01-01", "2026-12-31"]],
    [{ year: "2026", month: "13" }, ["2026-01-01", "2026-12-31"]], // 看不懂的月份當全年
    [{ year: "2026", month: "ytd" }, ["2026-01-01", TODAY]],
    [{ year: "2025", month: "ytd" }, ["2025-01-01", "2025-12-31"]], // 過去年份的今年至今就是全年
    [{ year: "2026", month: "custom", from: "2026-02-05", to: "2026-03-20" }, ["2026-02-05", "2026-03-20"]],
    [{ year: "2026", month: "custom", from: "2026-03-20", to: "2026-02-05" }, ["2026-01-01", "2026-12-31"]], // 起訖顛倒
    [{ year: "2026", month: "custom" }, ["2026-01-01", "2026-12-31"]],
    [{ period: "2026-03" }, ["2026-03-01", "2026-03-31"]],
    [{ period: "2026-3" }, ["2026-01-01", TODAY]], // 格式不對：退回預設
    [{ preset: "this_month" }, ["2026-11-01", TODAY]],
    [{ preset: "last_month" }, ["2026-10-01", "2026-10-31"]],
    [{ preset: "ytd" }, ["2026-01-01", TODAY]],
    [{ preset: "last_year" }, ["2025-01-01", "2025-12-31"]],
    [{ from: "2026-01-01", to: "2026-01-15" }, ["2026-01-01", "2026-01-15"]],
    [{ from: "2026-01-01", to: "oops" }, ["2026-01-01", TODAY]],
    [{ year: "abcd", month: "02" }, ["2026-01-01", TODAY]],
  ])("網址參數 %j → %j", (q, want) => {
    expect(reportRange(q, TODAY)).toEqual(want);
  });

  it("上個月會跨年", () => {
    expect(presetRange("last_month", "2026-01-05")).toEqual(["2025-12-01", "2025-12-31"]);
    expect(presetRange("last_month", "2024-03-31")).toEqual(["2024-02-01", "2024-02-29"]);
    expect(presetRange("nope", TODAY)).toBeNull();
  });

  it("期間對應到選單選項", () => {
    expect(rangeChoice("2026-02-01", "2026-02-28", TODAY)).toEqual({ year: "2026", month: "02" });
    expect(rangeChoice("2026-01-01", "2026-12-31", TODAY)).toEqual({ year: "2026", month: "all" });
    expect(rangeChoice("2026-01-01", TODAY, TODAY)).toEqual({ year: "2026", month: "ytd" });
    expect(rangeChoice("2026-02-01", "2026-02-27", TODAY)).toEqual({ year: "2026", month: "custom" });
    // 從去年 1/1 到今天不是「今年至今」
    expect(rangeChoice("2025-01-01", TODAY, TODAY)).toEqual({ year: "2025", month: "custom" });
    // 今天是 12/31：全年
    expect(rangeChoice("2026-01-01", "2026-12-31", "2026-12-31")).toEqual({ year: "2026", month: "all" });
  });

  it("選單選項送回來會得到同一段期間", () => {
    const ranges: [string, string][] = [
      ["2026-02-01", "2026-02-28"], ["2024-02-01", "2024-02-29"], ["2026-01-01", "2026-12-31"], ["2026-01-01", TODAY],
      ["2026-02-05", "2026-03-20"], ["2025-12-15", "2026-01-15"], ["2025-01-01", TODAY], ["2026-11-01", TODAY],
    ];
    for (const [from, to] of ranges) {
      const c = rangeChoice(from, to, TODAY);
      expect(reportRange({ ...c, from, to }, TODAY), `${from}–${to} → ${c.month}`).toEqual([from, to]);
    }
  });

  it("選單：年份、已關帳的月數、還沒到的月份不能選、今年才有今年至今", () => {
    const locked = new Set(["2026-02", "2026-03", "2024-12"]);
    const p = periodPicker({ year: "2026", month: "02" }, TODAY, locked, ["2025", "2026"]);
    expect(p.years).toEqual([{ year: "2026", closed: 2 }, { year: "2025", closed: 0 }, { year: "2024", closed: 1 }]);
    expect(p.months.filter((m) => m.locked).map((m) => m.value)).toEqual(["02", "03"]);
    expect(p.months.filter((m) => m.disabled).map((m) => m.value)).toEqual(["12"]);
    expect(p.ytd).toBe(true);
    expect(p.open).toEqual([]);

    // 沒有交易也沒有關帳：今年還是在清單裡
    expect(periodPicker({}, TODAY, new Set()).years).toEqual([{ year: "2026", closed: 0 }]);
    // 選了清單以外的年份，那年也要列出來；過去的年份沒有今年至今，12 個月都能選
    const old = periodPicker({ year: "2023", month: "all" }, TODAY, locked, ["2026"]);
    expect(old.years.map((y) => y.year)).toEqual(["2026", "2024", "2023"]);
    expect(old.ytd).toBe(false);
    expect(old.months.some((m) => m.disabled)).toBe(false);
    expect(old.open).toHaveLength(12);
    // 未來的年份：每個月都不能選
    expect(periodPicker({ year: "2027" }, TODAY, locked).months.every((m) => m.disabled)).toBe(true);
    // 跨月的自訂期間：只列出沒關帳的月份
    expect(periodPicker({ from: "2026-02-05", to: "2026-04-20" }, TODAY, locked).open).toEqual(["2026-04"]);
  });

  it("報表連結", () => {
    expect(reportLink("2026-03-01", "2026-03-31")).toBe("/reports?from=2026-03-01&to=2026-03-31");
    expect(reportRange({ period: monthReportLink("2026-03").split("=")[1] }, TODAY)).toEqual(monthRange("2026-03"));
  });

  it("月份的小工具", () => {
    expect(monthEnd("2024-02")).toBe("2024-02-29");
    expect(monthEnd("2026-13")).toBeNull();
    expect(monthStart("2026-11-12")).toBe("2026-11-01");
    expect(monthRange("2026-00")).toBeNull();
    expect(monthsBetween("2025-11-20", "2026-02-01")).toEqual(["2025-11", "2025-12", "2026-01", "2026-02"]);
    expect(monthsBetween("2026-03-01", "2026-02-01")).toEqual([]);
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonths("2024-02-29", 12)).toBe("2025-02-28");
    expect(addMonths("2026-11-15", 3)).toBe("2027-02-15");
    expect(addMonths("2026-01-15", -1)).toBe("2025-12-15");
  });
});
