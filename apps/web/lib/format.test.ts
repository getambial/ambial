import { expect, it } from "vitest";
import { formatDate } from "./format";

it("keeps the recorded calendar day when formatting dates across time zones", () => {
  expect(formatDate("2026-03-29")).toBe("29 Mar 2026");
  expect(formatDate("2026-03-29T23:30:00-07:00")).toBe("29 Mar 2026");
});
