import { describe, expect, it } from "vitest";
import {
  buildCsv,
  csvEscape,
  formatBalanceSheetCsv,
  safeReceiptEntryName,
  slugifyFileName,
} from "./csv";

describe("export CSV utilities", () => {
  it("escapes CSV formula-injection prefixes and double quotes while keeping raw decimals unquoted", () => {
    expect(csvEscape("=SUM(A1:A10)")).toBe(`"'=SUM(A1:A10)"`);
    expect(csvEscape("+cmd|' /C calc'!A0")).toBe(`"'+cmd|' /C calc'!A0"`);
    expect(csvEscape("-2+3")).toBe(`"'-2+3"`);
    expect(csvEscape("@malicious")).toBe(`"'@malicious"`);
    expect(csvEscape('Acme "Ltd"')).toBe(`"Acme ""Ltd"""`);

    const csv = buildCsv(
      ["Description", "Amount"],
      [
        ['=HYPERLINK("http://evil")', { decimal: "-42.50" }],
        ["Normal", { decimal: "100.00" }],
      ],
    );
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")",-42.50\r\n`);
    expect(csv).toContain(`"Normal",100.00\r\n`);
  });

  it("sanitizes receipt filenames against ZIP path traversal and long names", () => {
    expect(safeReceiptEntryName("2026-04-10", "abcdef123456", "../../etc/passwd")).toBe(
      "2026-04-10-abcdef12-passwd",
    );
    expect(safeReceiptEntryName("2026-04-10", "abcdef123456", "C:\\temp\\my receipt (1).pdf")).toBe(
      "2026-04-10-abcdef12-my_receipt_1_.pdf",
    );
    expect(safeReceiptEntryName(null, "123456789", "///")).toBe("12345678-receipt");
    expect(slugifyFileName("Northbridge Studio Ltd!!!")).toBe("northbridge-studio-ltd");
    expect(slugifyFileName("   ")).toBe("company");
  });

  it("formats a complete single-currency balance sheet and returns null when incomplete", () => {
    const csv = formatBalanceSheetCsv(
      {
        currencies: ["GBP"],
        issues: [],
        lines: [
          { account: "cash", amount: { currency: "GBP", minorUnits: "150000" }, entries: [] },
          { account: "earnings", amount: { currency: "GBP", minorUnits: "150000" }, entries: [] },
        ],
      },
      "2026-04-30",
    );
    expect(csv).not.toBeNull();
    expect(csv).toContain(`"2026-04-30","GBP","Assets","Cash at bank",1500.00`);
    expect(csv).toContain(`"2026-04-30","GBP","Check","Total liabilities and equity",1500.00`);

    expect(
      formatBalanceSheetCsv(
        {
          currencies: ["GBP"],
          issues: ["unreviewed"],
          lines: [],
        },
        "2026-04-30",
      ),
    ).toBeNull();
  });
});
