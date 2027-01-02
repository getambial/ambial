import { describe, expect, it } from "vitest";
import {
  addCalendarDays,
  computeNextRun,
  computeOccurrenceDate,
  isScheduleDue,
  isValidIsoDate,
} from "./recurring-invoices";

describe("recurring invoice calendar primitives", () => {
  it("validates real calendar dates including leap years and rejects out-of-range years", () => {
    expect(isValidIsoDate("2028-02-29")).toBe(true);
    expect(isValidIsoDate("2026-02-29")).toBe(false);
    expect(isValidIsoDate("2026-04-31")).toBe(false);
    expect(isValidIsoDate("2026-13-01")).toBe(false);
    expect(isValidIsoDate("0000-01-01")).toBe(false);
    expect(isValidIsoDate("0050-01-01")).toBe(false);
    expect(isValidIsoDate("1899-12-31")).toBe(false);
    expect(isValidIsoDate("not-a-date")).toBe(false);
    expect(() => addCalendarDays("0050-01-01", 30)).toThrow("Invalid date");
    expect(() => addCalendarDays("9999-12-31", 1)).toThrow("out of range");
    expect(() => computeOccurrenceDate("9999-12-01", "monthly", 1)).toThrow("out of range");
  });

  it("clamps month-end anchor dates without drifting across months or leap years", () => {
    expect(computeOccurrenceDate("2026-01-31", "monthly", 0)).toBe("2026-01-31");
    expect(computeOccurrenceDate("2026-01-31", "monthly", 1)).toBe("2026-02-28");
    expect(computeOccurrenceDate("2026-01-31", "monthly", 2)).toBe("2026-03-31");
    expect(computeOccurrenceDate("2026-01-31", "monthly", 3)).toBe("2026-04-30");
    expect(computeOccurrenceDate("2026-01-31", "monthly", 4)).toBe("2026-05-31");
    expect(computeOccurrenceDate("2026-01-31", "monthly", 25)).toBe("2028-02-29");

    // Quarterly anchored on Nov 30 -> Feb 28/29 -> May 30 -> Aug 30
    expect(computeOccurrenceDate("2025-11-30", "quarterly", 1)).toBe("2026-02-28");
    expect(computeOccurrenceDate("2025-11-30", "quarterly", 2)).toBe("2026-05-30");
    expect(computeOccurrenceDate("2027-11-30", "quarterly", 1)).toBe("2028-02-29");

    // Yearly anchored on Feb 29 clamps to Feb 28 in non-leap years and returns to Feb 29 in leap years
    expect(computeOccurrenceDate("2028-02-29", "yearly", 1)).toBe("2029-02-28");
    expect(computeOccurrenceDate("2028-02-29", "yearly", 4)).toBe("2032-02-29");
  });

  it("adds calendar days without DST drift and handles endDate completion cleanly", () => {
    expect(addCalendarDays("2026-03-15", 30)).toBe("2026-04-14");
    expect(addCalendarDays("2026-03-15", 0)).toBe("2026-03-15");
    expect(addCalendarDays("2028-02-28", 2)).toBe("2028-03-01");

    expect(computeNextRun("2026-01-01", "monthly", "2026-03-01", 2)).toEqual({
      completed: false,
      nextRunDate: "2026-03-01",
    });
    expect(computeNextRun("2026-01-01", "monthly", "2026-03-01", 3)).toEqual({
      completed: true,
      nextRunDate: null,
    });

    expect(isScheduleDue({ status: "active", nextRunDate: "2026-03-01" }, "2026-03-01")).toBe(true);
    expect(isScheduleDue({ status: "active", nextRunDate: "2026-03-02" }, "2026-03-01")).toBe(
      false,
    );
    expect(isScheduleDue({ status: "paused", nextRunDate: "2026-03-01" }, "2026-03-01")).toBe(
      false,
    );
    expect(isScheduleDue({ status: "completed", nextRunDate: null }, "2026-03-01")).toBe(false);
  });
});
