import { describe, expect, it } from "vitest";
import { dateRangePresets, periodQuarters } from "./date-range";
import {
  CALENDAR_YEAR_END,
  defaultFinancialYearEnd,
  defaultReportingCurrency,
  endOfLastFinancialQuarter,
  endOfLastFinancialYear,
  financialQuarters,
  financialYearContaining,
  financialYearForEndYear,
  formatFinancialYearEnd,
  formatQuarterSpan,
  isValidFinancialYearEnd,
  previousFinancialYear,
  UK_COMPANY_DEFAULT_YEAR_END,
  UK_TAX_YEAR_END,
} from "./financial-year";

describe("financial-year helpers", () => {
  it("validates calendar month/day combinations and rejects impossible dates", () => {
    expect(isValidFinancialYearEnd({ month: 3, day: 31 })).toBe(true);
    expect(isValidFinancialYearEnd({ month: 4, day: 5 })).toBe(true);
    expect(isValidFinancialYearEnd({ month: 2, day: 29 })).toBe(true);
    expect(isValidFinancialYearEnd({ month: 2, day: 30 })).toBe(false);
    expect(isValidFinancialYearEnd({ month: 4, day: 31 })).toBe(false);
    expect(isValidFinancialYearEnd({ month: 0, day: 15 })).toBe(false);
    expect(isValidFinancialYearEnd({ month: 13, day: 1 })).toBe(false);
    expect(isValidFinancialYearEnd({ month: 3.5, day: 10 })).toBe(false);
    expect(isValidFinancialYearEnd(null)).toBe(false);
  });

  it("derives sensible defaults per business profile", () => {
    expect(defaultFinancialYearEnd({ countryCode: "GB", businessType: "limited-company" })).toEqual(
      UK_COMPANY_DEFAULT_YEAR_END,
    );
    expect(defaultFinancialYearEnd({ countryCode: "GB", businessType: "sole-trader" })).toEqual(
      UK_TAX_YEAR_END,
    );
    expect(defaultFinancialYearEnd(null)).toEqual(CALENDAR_YEAR_END);
    expect(defaultReportingCurrency({ countryCode: "GB", businessType: "limited-company" })).toBe(
      "GBP",
    );
    expect(defaultReportingCurrency(null)).toBe("GBP");
  });

  it("computes contiguous financial years and quarters for 31 March year end", () => {
    const fye = { month: 3, day: 31 };
    expect(financialYearContaining("2026-03-31", fye)).toEqual({
      from: "2025-04-01",
      to: "2026-03-31",
      endYear: 2026,
      label: "FY 2025/26",
    });
    expect(financialYearContaining("2026-04-01", fye)).toEqual({
      from: "2026-04-01",
      to: "2027-03-31",
      endYear: 2027,
      label: "FY 2026/27",
    });
    expect(previousFinancialYear("2026-07-15", fye)).toEqual({
      from: "2025-04-01",
      to: "2026-03-31",
      endYear: 2026,
      label: "FY 2025/26",
    });

    const quarters = financialQuarters(2027, fye, "2026-08-10");
    expect(quarters).toEqual([
      { number: 1, from: "2026-04-01", to: "2026-06-30", disabled: false, clampedTo: "2026-06-30" },
      { number: 2, from: "2026-07-01", to: "2026-09-30", disabled: false, clampedTo: "2026-08-10" },
      { number: 3, from: "2026-10-01", to: "2026-12-31", disabled: true, clampedTo: "2026-12-31" },
      { number: 4, from: "2027-01-01", to: "2027-03-31", disabled: true, clampedTo: "2027-03-31" },
    ]);
    const q1 = quarters[0];
    if (!q1) throw new Error("Expected Q1");
    expect(formatQuarterSpan(q1.from, q1.to, fye)).toBe("Apr to Jun");
    expect(endOfLastFinancialQuarter("2026-08-10", fye)).toBe("2026-06-30");
    expect(endOfLastFinancialYear("2026-08-10", fye)).toBe("2026-03-31");
  });

  it("computes UK tax year (6 Apr to 5 Apr) quarters and boundaries accurately", () => {
    const fye = UK_TAX_YEAR_END;
    expect(financialYearContaining("2026-04-05", fye)).toEqual({
      from: "2025-04-06",
      to: "2026-04-05",
      endYear: 2026,
      label: "FY 2025/26",
    });
    expect(financialYearContaining("2026-04-06", fye)).toEqual({
      from: "2026-04-06",
      to: "2027-04-05",
      endYear: 2027,
      label: "FY 2026/27",
    });

    const quarters = financialQuarters(2027, fye, "2026-09-01");
    expect(quarters.map(({ number, from, to }) => ({ number, from, to }))).toEqual([
      { number: 1, from: "2026-04-06", to: "2026-07-05" },
      { number: 2, from: "2026-07-06", to: "2026-10-05" },
      { number: 3, from: "2026-10-06", to: "2027-01-05" },
      { number: 4, from: "2027-01-06", to: "2027-04-05" },
    ]);
    const q1 = quarters[0];
    if (!q1) throw new Error("Expected Q1");
    expect(formatQuarterSpan(q1.from, q1.to, fye)).toBe("6 Apr to 5 Jul");
    expect(endOfLastFinancialQuarter("2026-09-01", fye)).toBe("2026-07-05");
    expect(endOfLastFinancialYear("2026-09-01", fye)).toBe("2026-04-05");
    expect(formatFinancialYearEnd(fye)).toBe("5 Apr");
  });

  it("handles February month-end across leap and non-leap years with zero 1-day gaps", () => {
    const fye = { month: 2, day: 28 };
    const fy2028 = financialYearForEndYear(2028, fye);
    const fy2029 = financialYearForEndYear(2029, fye);
    expect(fy2028).toEqual({
      from: "2027-03-01",
      to: "2028-02-29",
      endYear: 2028,
      label: "FY 2027/28",
    });
    expect(fy2029).toEqual({
      from: "2028-03-01",
      to: "2029-02-28",
      endYear: 2029,
      label: "FY 2028/29",
    });

    const q2028 = financialQuarters(2028, fye, "2028-03-01");
    expect(q2028.map(({ from, to }) => [from, to])).toEqual([
      ["2027-03-01", "2027-05-31"],
      ["2027-06-01", "2027-08-31"],
      ["2027-09-01", "2027-11-30"],
      ["2027-12-01", "2028-02-29"],
    ]);
  });

  it("preserves calendar-year labels when FYE is 31 December", () => {
    expect(financialYearContaining("2026-06-15", CALENDAR_YEAR_END)).toEqual({
      from: "2026-01-01",
      to: "2026-12-31",
      endYear: 2026,
      label: "2026",
    });
    expect(endOfLastFinancialQuarter("2026-05-10", CALENDAR_YEAR_END)).toBe("2026-03-31");
    expect(endOfLastFinancialYear("2026-05-10", CALENDAR_YEAR_END)).toBe("2025-12-31");
  });

  it("handles explicit 29 Feb, non-month-end high days and exact boundary dates without gaps", () => {
    // Explicit 29 Feb resolves to 29 Feb in leap years and 28 Feb in non-leap years with contiguous boundaries
    expect(financialYearForEndYear(2028, { month: 2, day: 29 })).toEqual({
      from: "2027-03-01",
      to: "2028-02-29",
      endYear: 2028,
      label: "FY 2027/28",
    });
    expect(financialYearForEndYear(2029, { month: 2, day: 29 })).toEqual({
      from: "2028-03-01",
      to: "2029-02-28",
      endYear: 2029,
      label: "FY 2028/29",
    });

    // High-day non-month-end dates shifted across shorter months still partition the full FY contiguously
    for (const fye of [
      { month: 5, day: 30 },
      { month: 1, day: 30 },
      { month: 1, day: 31 },
    ]) {
      const fy = financialYearForEndYear(2027, fye);
      const qs = financialQuarters(2027, fye, "2027-12-31");
      expect(qs[0]?.from).toBe(fy.from);
      expect(qs[3]?.to).toBe(fy.to);
      for (let i = 0; i < 3; i++) {
        const cur = qs[i];
        const next = qs[i + 1];
        if (!cur || !next) throw new Error("Expected 4 quarters");
        const dayAfter = new Date(`${cur.to}T00:00:00Z`);
        dayAfter.setUTCDate(dayAfter.getUTCDate() + 1);
        expect(dayAfter.toISOString().slice(0, 10)).toBe(next.from);
      }
    }

    // Exact boundary dates for endOfLastFinancialQuarter / endOfLastFinancialYear
    const mar31 = { month: 3, day: 31 };
    expect(endOfLastFinancialQuarter("2026-03-31", mar31)).toBe("2025-12-31");
    expect(endOfLastFinancialQuarter("2026-04-01", mar31)).toBe("2026-03-31");
    expect(endOfLastFinancialQuarter("2026-05-15", mar31)).toBe("2026-03-31"); // Q1 rolls back to prior FY Q4
    expect(endOfLastFinancialQuarter("2026-06-30", mar31)).toBe("2026-03-31");
    expect(endOfLastFinancialQuarter("2026-07-01", mar31)).toBe("2026-06-30");
    expect(endOfLastFinancialYear("2026-03-31", mar31)).toBe("2025-03-31");
    expect(endOfLastFinancialYear("2026-04-01", mar31)).toBe("2026-03-31");

    // dateRangePresets & periodQuarters integration for non-calendar FYEs
    const presets = dateRangePresets("2026-08-14", mar31);
    expect(presets.slice(0, 2)).toEqual([
      { label: "This financial year", range: { from: "2026-04-01", to: "2026-08-14" } },
      { label: "Last financial year", range: { from: "2025-04-01", to: "2026-03-31" } },
    ]);
    const taxQuarters = periodQuarters(2027, "2026-08-14", UK_TAX_YEAR_END);
    expect(taxQuarters.map((q) => [q.label, q.months, q.range, q.disabled])).toEqual([
      ["Q1", "6 Apr to 5 Jul", { from: "2026-04-06", to: "2026-07-05" }, false],
      ["Q2", "6 Jul to 5 Oct", { from: "2026-07-06", to: "2026-08-14" }, false],
      ["Q3", "6 Oct to 5 Jan", { from: "2026-10-06", to: "2027-01-05" }, true],
      ["Q4", "6 Jan to 5 Apr", { from: "2027-01-06", to: "2027-04-05" }, true],
    ]);
  });
});
