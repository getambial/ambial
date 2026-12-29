// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { parse } from "csv-parse/sync";
import { afterEach, expect, it, vi } from "vitest";
import type { CompanyReport } from "@/lib/reports";
import { BalanceSheetActions } from "./balance-sheet";
import { balanceSheetCsv } from "./balance-sheet-export";

type Sheet = CompanyReport["balanceSheet"];
const money = (minorUnits: string) => ({ currency: "GBP" as const, minorUnits });
const sheet: Sheet = {
  currencies: ["GBP"],
  issues: [],
  lines: [
    { account: "cash", amount: money("2300"), entries: [] },
    { account: "director-payable", amount: money("3000"), entries: [] },
    { account: "earnings", amount: money("-700"), entries: [] },
  ],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("exports the balance sheet's exact visible sections, signed amounts, totals and cutoff", () => {
  const csv = balanceSheetCsv(sheet, "2026-11-30");
  expect(csv).not.toBeNull();
  expect(parse(csv ?? "")).toEqual([
    ["Balance sheet", ""],
    ["As at", "30 Nov 2026"],
    ["Currency", "GBP"],
    ["Item", "Balance"],
    ["Assets", ""],
    ["Cash at bank", "23.00"],
    ["Total assets", "23.00"],
    ["Liabilities", ""],
    ["Amounts owed to directors", "30.00"],
    ["Total liabilities", "30.00"],
    ["Equity", ""],
    ["Retained profit / loss", "-7.00"],
    ["Total equity", "-7.00"],
    ["Total liabilities and equity", "23.00"],
  ]);
});

it("preserves minor units beyond floating-point precision in spreadsheet-ready decimal amounts", () => {
  const csv = balanceSheetCsv(
    {
      ...sheet,
      lines: [{ account: "cash", amount: money("9007199254740993"), entries: [] }],
    },
    "2026-11-30",
  );
  expect(parse(csv ?? "")).toContainEqual(["Cash at bank", "90071992547409.93"]);
  expect(parse(csv ?? "")).toContainEqual(["Total assets", "90071992547409.93"]);
});

it.each<Sheet>([
  { ...sheet, issues: ["opening-balance"] },
  { ...sheet, currencies: ["GBP", "EUR"] },
  { currencies: [], issues: [], lines: [] },
  { ...sheet, lines: [] },
  {
    ...sheet,
    lines: [{ account: "cash", amount: { currency: "EUR", minorUnits: "100" }, entries: [] }],
  },
])("does not export incomplete, empty or mixed-currency figures", (balanceSheet) => {
  expect(balanceSheetCsv(balanceSheet, "2026-11-30")).toBeNull();
  render(<BalanceSheetActions balanceSheet={balanceSheet} asOf="2026-11-30" />);
  expect(screen.queryByRole("button", { name: "Export CSV" })).toBeNull();
});

it("downloads a named UTF-8 CSV and releases the download URL", async () => {
  vi.useFakeTimers();
  const createObjectURL = vi.fn<(blob: Blob) => string>(() => "blob:balance-sheet");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
  const anchors: HTMLAnchorElement[] = [];
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    anchors.push(this);
  });
  render(<BalanceSheetActions balanceSheet={sheet} asOf="2026-11-30" />);
  fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
  expect(click).toHaveBeenCalledOnce();
  const anchor = anchors[0];
  expect(anchor?.download).toBe("balance-sheet-2026-11-30.csv");
  expect(anchor?.getAttribute("href")).toBe("blob:balance-sheet");
  expect(document.querySelector("a[download]")).toBeNull();
  const blob = createObjectURL.mock.calls[0]?.[0];
  expect(blob).toBeDefined();
  if (!blob) throw new Error("No CSV download created");
  expect(blob.type).toBe("text/csv;charset=utf-8");
  vi.runAllTimers();
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:balance-sheet");
  vi.useRealTimers();
  const reader = new FileReader();
  const contents = new Promise((resolve) => {
    reader.onload = () => resolve(reader.result);
  });
  reader.readAsText(blob);
  expect(await contents).toBe(balanceSheetCsv(sheet, "2026-11-30"));
});

it("opens the system print dialogue even when the report is unavailable", () => {
  const print = vi.spyOn(window, "print").mockImplementation(() => {});
  render(
    <BalanceSheetActions balanceSheet={{ ...sheet, issues: ["unreviewed"] }} asOf="2026-11-30" />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Print balance sheet" }));
  expect(print).toHaveBeenCalledOnce();
});
