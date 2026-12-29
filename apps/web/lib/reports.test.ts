import { calendarQuarters, dateRangePresets } from "./date-range";
import { expect, it } from "vitest";
import { reportPeriod } from "./reports";

it("uses month to date by default and includes the last day of a past month", () => {
  expect(reportPeriod({}, "2024-03-10")).toEqual({ from: "2024-03-01", to: "2024-03-10" });
  expect(reportPeriod({ month: "2024-02" }, "2024-03-10")).toEqual({
    from: "2024-02-01",
    to: "2024-02-29",
  });
  expect(reportPeriod({ month: "2024-13" }, "2024-03-10")).toBeNull();
  expect(reportPeriod({ month: "2024-04" }, "2024-03-10")).toBeNull();
});

it("accepts inclusive cross-year ranges and rejects ambiguous or invalid report URLs", () => {
  const today = "2024-03-10";
  const range = { from: "2023-12-30", to: "2024-02-29" };
  expect(reportPeriod(range, today)).toEqual(range);
  for (const invalid of [
    { from: range.from },
    { to: range.to },
    { ...range, month: "2024-02" },
    { ...range, from: [range.from] },
    { ...range, from: "2024-02-30" },
    { ...range, to: "2024-03-11" },
    { from: "2024-03-01", to: "2024-02-29" },
  ])
    expect(reportPeriod(invalid, today)).toBeNull();
});

it("handles year rollover, leap-day month ends and the current partial quarter", () => {
  expect(dateRangePresets("2024-01-01").find(({ label }) => label === "Last month")?.range).toEqual(
    { from: "2023-12-01", to: "2023-12-31" },
  );
  expect(dateRangePresets("2024-03-10").find(({ label }) => label === "Last month")?.range.to).toBe(
    "2024-02-29",
  );
  const quarters = calendarQuarters(2024, "2024-05-30");
  expect(quarters.map((q) => q.disabled)).toEqual([false, false, true, true]);
  expect(quarters[1]?.range).toEqual({ from: "2024-04-01", to: "2024-05-30" });
});
