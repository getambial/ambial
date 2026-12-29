import { describe, expect, it } from "vitest";
import { addMoney, moneyDecimal, parseMoney } from "../money/index.ts";
import {
  TaxValidationError,
  calculateDocumentTax,
  calculateLineTax,
  createTaxRate,
  createTaxSchedule,
  summarizeTaxPeriod,
} from "./index.ts";

function expectTaxErrorCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(TaxValidationError);
    expect((error as TaxValidationError).code).toBe(code);
    return;
  }
  throw new Error(`Expected TaxValidationError(${code}) to be thrown`);
}

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

const sampleSchedule = createTaxSchedule([
  { id: "std-20", code: "STD20", name: "Standard 20%", percentage: "20", treatment: "standard" },
  { id: "red-5", code: "RED5", name: "Reduced 5%", percentage: "5", treatment: "reduced" },
  { id: "zero", code: "ZERO", name: "Zero Rated", percentage: "0", treatment: "zero" },
  { id: "exempt", code: "EXEMPT", name: "Exempt", percentage: "0", treatment: "exempt" },
  {
    id: "rc-20",
    code: "RC20",
    name: "Reverse Charge 20%",
    percentage: "20",
    treatment: "reverse-charge",
  },
  {
    id: "oos",
    code: "OOS",
    name: "Outside Scope",
    percentage: "0",
    treatment: "outside-scope",
  },
]);

const std20 = must(sampleSchedule.get("std-20"), "std-20");
const red5 = must(sampleSchedule.get("red-5"), "red-5");
const zeroRate = must(sampleSchedule.get("zero"), "zero");
const exemptRate = must(sampleSchedule.get("exempt"), "exempt");
const rc20 = must(sampleSchedule.get("rc-20"), "rc-20");
const oosRate = must(sampleSchedule.get("oos"), "oos");

describe("tax rates and schedules", () => {
  it("validates treatments, decimal percentages, defaults, and uniqueness", () => {
    expect(std20.recoverable).toBe(true);
    expect(rc20.recoverable).toBe(true);
    expect(exemptRate.recoverable).toBe(false);
    expect(oosRate.recoverable).toBe(false);
    expect(sampleSchedule.getByCode("STD20")?.id).toBe("std-20");

    // Fractional rate (e.g. 7.75% sales tax or 8.1% Swiss VAT)
    const chVat = createTaxRate({
      id: "ch-std",
      code: "CH81",
      name: "Swiss Standard 8.1%",
      percentage: "8.1",
      treatment: "standard",
    });
    expect(chVat.percentage).toBe("8.1");

    expectTaxErrorCode(
      () =>
        createTaxRate({
          id: "bad-exempt",
          code: "BE",
          name: "Bad Exempt",
          percentage: "20",
          treatment: "exempt",
        }),
      "invalid-tax-percentage",
    );
    expectTaxErrorCode(
      () =>
        createTaxRate({
          id: "bad-pct",
          code: "BP",
          name: "Bad Pct",
          percentage: "-5",
          treatment: "standard",
        }),
      "invalid-tax-percentage",
    );
    expectTaxErrorCode(
      () =>
        createTaxRate({
          id: "bad-treat",
          code: "BT",
          name: "Bad Treatment",
          percentage: "10",
          // @ts-expect-error testing runtime guard
          treatment: "flat-rate",
        }),
      "invalid-tax-treatment",
    );
    expectTaxErrorCode(
      () =>
        createTaxSchedule([
          { id: "a", code: "C1", name: "A", percentage: "20", treatment: "standard" },
          { id: "a", code: "C2", name: "B", percentage: "5", treatment: "reduced" },
        ]),
      "duplicate-tax-rate-id",
    );
    expectTaxErrorCode(
      () =>
        createTaxSchedule([
          { id: "a", code: "C1", name: "A", percentage: "20", treatment: "standard" },
          { id: "b", code: "C1", name: "B", percentage: "5", treatment: "reduced" },
        ]),
      "duplicate-tax-rate-code",
    );
  });
});

describe("calculateLineTax", () => {
  it("preserves net + tax === gross for exclusive and inclusive modes across 0, 2, and 3 decimals", () => {
    // Exclusive 20% on £100.00 -> net £100.00, tax £20.00, gross £120.00
    const excl = calculateLineTax({ amount: parseMoney("100.00", "GBP"), rate: std20 });
    expect(moneyDecimal(excl.net)).toBe("100.00");
    expect(moneyDecimal(excl.tax)).toBe("20.00");
    expect(moneyDecimal(excl.gross)).toBe("120.00");
    expect(addMoney(excl.net, excl.tax)).toEqual(excl.gross);

    // Inclusive 20% on £10.00 -> exact VAT fraction 1/6 = £1.67, net = £8.33, gross = £10.00
    const incl = calculateLineTax({
      amount: parseMoney("10.00", "GBP"),
      rate: std20,
      mode: "inclusive",
    });
    expect(moneyDecimal(incl.net)).toBe("8.33");
    expect(moneyDecimal(incl.tax)).toBe("1.67");
    expect(moneyDecimal(incl.gross)).toBe("10.00");
    expect(addMoney(incl.net, incl.tax)).toEqual(incl.gross);

    // Negative credit note preserves exact signed symmetry
    const credit = calculateLineTax({
      amount: parseMoney("-10.00", "GBP"),
      rate: std20,
      mode: "inclusive",
    });
    expect(moneyDecimal(credit.net)).toBe("-8.33");
    expect(moneyDecimal(credit.tax)).toBe("-1.67");
    expect(moneyDecimal(credit.gross)).toBe("-10.00");
    expect(addMoney(credit.net, credit.tax)).toEqual(credit.gross);

    // 0-decimal JPY at 10% consumption tax (inclusive ¥1,100 -> net ¥1,000, tax ¥100)
    const jpyTax = createTaxRate({
      id: "jp-10",
      code: "JP10",
      name: "Japan 10%",
      percentage: "10",
      treatment: "standard",
    });
    const jpy = calculateLineTax({
      amount: parseMoney("1100", "JPY"),
      rate: jpyTax,
      mode: "inclusive",
    });
    expect(moneyDecimal(jpy.net)).toBe("1000");
    expect(moneyDecimal(jpy.tax)).toBe("100");
    expect(moneyDecimal(jpy.gross)).toBe("1100");

    // 3-decimal KWD at 5% VAT on 10.005 KWD (exact half-away-from-zero vs half-even)
    const kwdExcl = calculateLineTax({
      amount: parseMoney("10.010", "KWD"),
      rate: red5,
      rounding: "half-away-from-zero",
    });
    expect(moneyDecimal(kwdExcl.tax)).toBe("0.501");
    expect(moneyDecimal(kwdExcl.gross)).toBe("10.511");

    const kwdEven = calculateLineTax({
      amount: parseMoney("10.010", "KWD"),
      rate: red5,
      rounding: "half-even",
    });
    expect(moneyDecimal(kwdEven.tax)).toBe("0.500");
    expect(moneyDecimal(kwdEven.gross)).toBe("10.510");

    // Huge bigint above MAX_SAFE_INTEGER stays exact
    const huge = calculateLineTax({
      amount: parseMoney("9007199254740993.00", "GBP"),
      rate: std20,
    });
    expect(moneyDecimal(huge.tax)).toBe("1801439850948198.60");
    expect(addMoney(huge.net, huge.tax)).toEqual(huge.gross);
  });

  it("handles reverse-charge lines with zero cash tax and exact notional reverseChargeTax", () => {
    const rc = calculateLineTax({
      amount: parseMoney("250.00", "GBP"),
      rate: rc20,
      mode: "exclusive",
    });
    expect(moneyDecimal(rc.net)).toBe("250.00");
    expect(moneyDecimal(rc.tax)).toBe("0.00");
    expect(moneyDecimal(rc.gross)).toBe("250.00");
    expect(moneyDecimal(rc.reverseChargeTax)).toBe("50.00");

    // Inclusive mode on reverse-charge does not strip tax from cash amount
    const rcIncl = calculateLineTax({
      amount: parseMoney("250.00", "GBP"),
      rate: rc20,
      mode: "inclusive",
    });
    expect(moneyDecimal(rcIncl.net)).toBe("250.00");
    expect(moneyDecimal(rcIncl.tax)).toBe("0.00");
    expect(moneyDecimal(rcIncl.gross)).toBe("250.00");
    expect(moneyDecimal(rcIncl.reverseChargeTax)).toBe("50.00");
  });

  it("validates tax mode and rounding mode even when tax is zero", () => {
    expectTaxErrorCode(
      () =>
        calculateLineTax({
          amount: parseMoney("100.00", "GBP"),
          rate: zeroRate,
          // @ts-expect-error testing runtime guard
          mode: "compound",
        }),
      "invalid-tax-mode",
    );
    expectTaxErrorCode(
      () =>
        calculateLineTax({
          amount: parseMoney("100.00", "GBP"),
          rate: zeroRate,
          // @ts-expect-error testing runtime guard
          rounding: "half-up",
        }),
      "invalid-rounding-mode",
    );
  });
});

describe("calculateDocumentTax", () => {
  it("distinguishes per-line vs per-rate rounding while keeping totalNet + totalTax === totalGross", () => {
    // 3 lines of £0.03 exclusive at 20%:
    // per-line: each line tax = 0.006 -> rounds to £0.01 x 3 = £0.03 total tax
    // per-rate: combined net = £0.09, 20% of £0.09 = £0.018 -> rounds to £0.02 total tax!
    const lines = [
      { id: "l1", amount: parseMoney("0.03", "GBP"), rate: std20 },
      { id: "l2", amount: parseMoney("0.03", "GBP"), rate: std20 },
      { id: "l3", amount: parseMoney("0.03", "GBP"), rate: std20 },
    ];

    const perLine = calculateDocumentTax({
      currency: "GBP",
      lines,
      roundingStrategy: "per-line",
    });
    expect(moneyDecimal(perLine.totalNet)).toBe("0.09");
    expect(moneyDecimal(perLine.totalTax)).toBe("0.03");
    expect(moneyDecimal(perLine.totalGross)).toBe("0.12");
    expect(addMoney(perLine.totalNet, perLine.totalTax)).toEqual(perLine.totalGross);

    const perRate = calculateDocumentTax({
      currency: "GBP",
      lines,
      roundingStrategy: "per-rate",
    });
    expect(moneyDecimal(perRate.totalNet)).toBe("0.09");
    expect(moneyDecimal(perRate.totalTax)).toBe("0.02");
    expect(moneyDecimal(perRate.totalGross)).toBe("0.11");
    expect(addMoney(perRate.totalNet, perRate.totalTax)).toEqual(perRate.totalGross);
  });

  it("groups multi-rate invoices cleanly and rejects currency mismatches and duplicate line ids", () => {
    const doc = calculateDocumentTax({
      currency: "GBP",
      mode: "exclusive",
      lines: [
        { id: "consulting", amount: parseMoney("1000.00", "GBP"), rate: std20 },
        { id: "energy", amount: parseMoney("200.00", "GBP"), rate: red5 },
        { id: "books", amount: parseMoney("50.00", "GBP"), rate: zeroRate },
        { id: "us-saas", amount: parseMoney("100.00", "GBP"), rate: rc20 },
      ],
    });
    expect(moneyDecimal(doc.totalNet)).toBe("1350.00");
    expect(moneyDecimal(doc.totalTax)).toBe("210.00");
    expect(moneyDecimal(doc.totalGross)).toBe("1560.00");
    expect(moneyDecimal(doc.totalReverseChargeTax)).toBe("20.00");
    expect(doc.byRate.map((g) => g.rate.code)).toEqual(["RC20", "RED5", "STD20", "ZERO"]);

    expectTaxErrorCode(
      () =>
        calculateDocumentTax({
          currency: "GBP",
          lines: [{ id: "bad-cur", amount: parseMoney("10.00", "EUR") as never, rate: std20 }],
        }),
      "currency-mismatch",
    );
    expectTaxErrorCode(
      () =>
        calculateDocumentTax({
          currency: "GBP",
          lines: [
            { id: "dup", amount: parseMoney("10.00", "GBP"), rate: std20 },
            { id: "dup", amount: parseMoney("20.00", "GBP"), rate: std20 },
          ],
        }),
      "duplicate-entry-id",
    );
  });
});

describe("summarizeTaxPeriod", () => {
  it("computes quarterly multi-rate tax summary including credit notes, reverse charge, blocked input tax, and outside-scope exclusion", () => {
    const sale1 = calculateLineTax({ amount: parseMoney("5000.00", "GBP"), rate: std20 });
    const creditNote = calculateLineTax({ amount: parseMoney("-500.00", "GBP"), rate: std20 });
    const zeroExport = calculateLineTax({ amount: parseMoney("1200.00", "GBP"), rate: zeroRate });
    const hosting = calculateLineTax({ amount: parseMoney("300.00", "GBP"), rate: std20 });
    const clientDinner = calculateLineTax({ amount: parseMoney("100.00", "GBP"), rate: std20 });
    const awsUs = calculateLineTax({ amount: parseMoney("400.00", "GBP"), rate: rc20 });
    const bankInterest = calculateLineTax({ amount: parseMoney("50.00", "GBP"), rate: exemptRate });
    const salary = calculateLineTax({ amount: parseMoney("2000.00", "GBP"), rate: oosRate });

    const summary = summarizeTaxPeriod(
      [
        // Outside period -> ignored
        {
          id: "prior-q",
          date: "2026-03-31",
          direction: "sale",
          rate: std20,
          net: parseMoney("999.00", "GBP"),
          tax: parseMoney("199.80", "GBP"),
        },
        { id: "s1", date: "2026-04-10", direction: "sale", ...sale1 },
        { id: "cn1", date: "2026-04-20", direction: "sale", ...creditNote },
        { id: "s2", date: "2026-05-01", direction: "sale", ...zeroExport },
        { id: "s3", date: "2026-05-15", direction: "sale", ...bankInterest },
        { id: "p1", date: "2026-04-15", direction: "purchase", ...hosting },
        // Blocked input VAT (e.g. client entertainment): recoverable = false
        {
          id: "p2",
          date: "2026-05-05",
          direction: "purchase",
          ...clientDinner,
          recoverable: false,
        },
        // Reverse-charge US SaaS purchase: £80 added to BOTH outputTax and recoverableInputTax
        { id: "p3", date: "2026-06-01", direction: "purchase", ...awsUs },
        // Outside-scope salary: excluded from purchasesNet
        { id: "p4", date: "2026-06-28", direction: "purchase", ...salary },
      ],
      { from: "2026-04-01", to: "2026-06-30" },
    );

    const gbp = must(summary.byCurrency[0], "GBP tax summary");
    // Sales net (in scope): 5000 - 500 + 1200 + 50 = 5750
    expect(moneyDecimal(gbp.salesNet)).toBe("5750.00");
    // Output tax: (1000 - 100) + 80 (reverse charge) = 980
    expect(moneyDecimal(gbp.outputTax)).toBe("980.00");
    // Purchases net (in scope): 300 + 100 + 400 = 800 (excludes 2000 salary)
    expect(moneyDecimal(gbp.purchasesNet)).toBe("800.00");
    expect(moneyDecimal(gbp.outsideScopePurchasesNet)).toBe("2000.00");
    // Input tax: 60 (hosting) + 20 (dinner) + 80 (aws RC) = 160
    expect(moneyDecimal(gbp.inputTax)).toBe("160.00");
    // Recoverable input tax: 60 + 80 = 140; non-recoverable: 20
    expect(moneyDecimal(gbp.recoverableInputTax)).toBe("140.00");
    expect(moneyDecimal(gbp.nonRecoverableInputTax)).toBe("20.00");
    expect(moneyDecimal(gbp.reverseChargePurchasesNet)).toBe("400.00");
    expect(moneyDecimal(gbp.reverseChargeTax)).toBe("80.00");
    // Net tax payable = 980 - 140 = 840 (note reverse charge nets to 0, blocked £20 is not deducted!)
    expect(moneyDecimal(gbp.netTaxPayable)).toBe("840.00");
  });

  it("rejects mismatched treatments, invalid periods, and duplicate entry ids", () => {
    expectTaxErrorCode(
      () =>
        summarizeTaxPeriod([], {
          from: "2026-06-30",
          to: "2026-04-01",
        }),
      "invalid-period",
    );
    expectTaxErrorCode(
      () =>
        summarizeTaxPeriod(
          [
            {
              id: "bad-rc",
              date: "2026-05-01",
              direction: "purchase",
              rate: std20,
              net: parseMoney("100.00", "GBP"),
              tax: parseMoney("20.00", "GBP"),
              reverseChargeTax: parseMoney("20.00", "GBP"),
            },
          ],
          { from: "2026-04-01", to: "2026-06-30" },
        ),
      "invalid-tax-treatment",
    );
    expectTaxErrorCode(
      () =>
        summarizeTaxPeriod(
          [
            {
              id: "bad-rc-cash",
              date: "2026-05-01",
              direction: "purchase",
              rate: rc20,
              net: parseMoney("100.00", "GBP"),
              tax: parseMoney("20.00", "GBP"),
              reverseChargeTax: parseMoney("20.00", "GBP"),
            },
          ],
          { from: "2026-04-01", to: "2026-06-30" },
        ),
      "invalid-tax-treatment",
    );
    expectTaxErrorCode(
      () =>
        summarizeTaxPeriod(
          [
            {
              id: "bad-exempt-tax",
              date: "2026-05-01",
              direction: "sale",
              rate: exemptRate,
              net: parseMoney("100.00", "GBP"),
              tax: parseMoney("20.00", "GBP"),
            },
          ],
          { from: "2026-04-01", to: "2026-06-30" },
        ),
      "invalid-tax-treatment",
    );
  });

  it("covers inclusive per-rate rounding, all rounding modes, reverse-charge sales, blocked reverse-charge purchases, multi-currency, and all error codes", () => {
    // Inclusive per-rate vs per-line: 3 lines of £0.04 gross at 20%:
    // per-line: 4 * 20 / 120 = 0.666p -> 1p each = 3p tax, 9p net
    // per-rate: 12 * 20 / 120 = 2p exact tax, 10p net (totalGross still £0.12!)
    const inclLines = [
      { id: "i1", amount: parseMoney("0.04", "GBP"), rate: std20 },
      { id: "i2", amount: parseMoney("0.04", "GBP"), rate: std20 },
      { id: "i3", amount: parseMoney("0.04", "GBP"), rate: std20 },
    ];
    const inclPerLine = calculateDocumentTax({
      currency: "GBP",
      mode: "inclusive",
      roundingStrategy: "per-line",
      lines: inclLines,
    });
    expect(moneyDecimal(inclPerLine.totalTax)).toBe("0.03");
    expect(moneyDecimal(inclPerLine.totalNet)).toBe("0.09");
    expect(moneyDecimal(inclPerLine.totalGross)).toBe("0.12");

    const inclPerRate = calculateDocumentTax({
      currency: "GBP",
      mode: "inclusive",
      roundingStrategy: "per-rate",
      lines: inclLines,
    });
    expect(moneyDecimal(inclPerRate.totalTax)).toBe("0.02");
    expect(moneyDecimal(inclPerRate.totalNet)).toBe("0.10");
    expect(moneyDecimal(inclPerRate.totalGross)).toBe("0.12");
    expect(addMoney(inclPerRate.totalNet, inclPerRate.totalTax)).toEqual(inclPerRate.totalGross);

    // Empty document returns exact zero totals
    const emptyDoc = calculateDocumentTax({ currency: "GBP", lines: [] });
    expect(emptyDoc.totalGross.minorUnits).toBe(0n);
    expect(emptyDoc.byRate).toHaveLength(0);

    // trunc / floor / ceil on positive and negative amounts (£0.03 * 20% = 0.6p; -£0.03 * 20% = -0.6p)
    expect(
      calculateLineTax({ amount: parseMoney("0.03", "GBP"), rate: std20, rounding: "trunc" }).tax
        .minorUnits,
    ).toBe(0n);
    expect(
      calculateLineTax({ amount: parseMoney("-0.03", "GBP"), rate: std20, rounding: "floor" }).tax
        .minorUnits,
    ).toBe(-1n);
    expect(
      calculateLineTax({ amount: parseMoney("-0.03", "GBP"), rate: std20, rounding: "ceil" }).tax
        .minorUnits,
    ).toBe(0n);

    // Reverse-charge sale (adds to salesNet & reverseChargeSalesNet, 0 to outputTax) +
    // non-recoverable reverse-charge purchase (adds to outputTax & nonRecoverableInputTax, so netTaxPayable = +20) +
    // multi-currency EUR entry + leap day 2024-02-29
    const rcSale = calculateLineTax({ amount: parseMoney("1000.00", "GBP"), rate: rc20 });
    const rcBlockedBuy = calculateLineTax({ amount: parseMoney("100.00", "GBP"), rate: rc20 });
    const eurSale = calculateLineTax({ amount: parseMoney("200.00", "EUR"), rate: std20 });
    const multi = summarizeTaxPeriod(
      [
        { id: "rc-s", date: "2024-02-29", direction: "sale", ...rcSale },
        {
          id: "rc-p-blocked",
          date: "2024-02-29",
          direction: "purchase",
          ...rcBlockedBuy,
          recoverable: false,
        },
        { id: "eur-s", date: "2024-02-29", direction: "sale", ...eurSale },
      ],
      { from: "2024-02-29", to: "2024-02-29" },
    );
    expect(multi.byCurrency.map((c) => c.currency)).toEqual(["EUR", "GBP"]);
    const gbpMulti = must(
      multi.byCurrency.find((c) => c.currency === "GBP"),
      "GBP multi",
    );
    expect(moneyDecimal(gbpMulti.salesNet)).toBe("1000.00");
    expect(moneyDecimal(gbpMulti.reverseChargeSalesNet)).toBe("1000.00");
    expect(moneyDecimal(gbpMulti.outputTax)).toBe("20.00");
    expect(moneyDecimal(gbpMulti.recoverableInputTax)).toBe("0.00");
    expect(moneyDecimal(gbpMulti.nonRecoverableInputTax)).toBe("20.00");
    expect(moneyDecimal(gbpMulti.netTaxPayable)).toBe("20.00");

    // Conflicting rate.id across sale vs purchase and across recoverable flag must throw
    const altStd = createTaxRate({
      id: "std-20",
      code: "STD20",
      name: "Standard 20%",
      percentage: "20",
      treatment: "standard",
      recoverable: false,
    });
    expectTaxErrorCode(
      () =>
        calculateDocumentTax({
          currency: "GBP",
          lines: [
            { id: "a", amount: parseMoney("10.00", "GBP"), rate: std20 },
            { id: "b", amount: parseMoney("10.00", "GBP"), rate: altStd },
          ],
        }),
      "duplicate-tax-rate-id",
    );
    expectTaxErrorCode(
      () =>
        summarizeTaxPeriod(
          [
            { id: "a", date: "2026-04-01", direction: "sale", ...eurSale, rate: std20 },
            {
              id: "b",
              date: "2026-04-02",
              direction: "purchase",
              rate: altStd,
              net: parseMoney("10.00", "GBP"),
              tax: parseMoney("2.00", "GBP"),
            },
          ],
          { from: "2026-04-01", to: "2026-06-30" },
        ),
      "duplicate-tax-rate-id",
    );

    // Remaining error codes
    expectTaxErrorCode(
      () => createTaxRate({ id: " ", code: "X", name: "X", percentage: "0", treatment: "zero" }),
      "invalid-tax-rate-id",
    );
    expectTaxErrorCode(
      () =>
        calculateDocumentTax({
          currency: "GBP",
          lines: [{ id: "   ", amount: parseMoney("10.00", "GBP"), rate: std20 }],
        }),
      "empty-entry-id",
    );
    expectTaxErrorCode(
      () =>
        calculateDocumentTax({
          currency: "GBP",
          lines: [],
          // @ts-expect-error testing runtime guard
          roundingStrategy: "per-invoice",
        }),
      "invalid-rounding-strategy",
    );
    expectTaxErrorCode(
      () =>
        summarizeTaxPeriod(
          [
            {
              id: " ",
              date: "2026-04-01",
              direction: "sale",
              ...sale1Stub(),
            },
          ],
          { from: "2026-04-01", to: "2026-06-30" },
        ),
      "empty-entry-id",
    );
    expectTaxErrorCode(
      () =>
        summarizeTaxPeriod(
          [
            { id: "d1", date: "2026-04-01", direction: "sale", ...sale1Stub() },
            { id: "d1", date: "2026-04-02", direction: "sale", ...sale1Stub() },
          ],
          { from: "2026-04-01", to: "2026-06-30" },
        ),
      "duplicate-entry-id",
    );
    expectTaxErrorCode(
      () =>
        summarizeTaxPeriod(
          [
            {
              id: "bad-dir",
              date: "2026-04-01",
              // @ts-expect-error testing runtime guard
              direction: "transfer",
              ...sale1Stub(),
            },
          ],
          { from: "2026-04-01", to: "2026-06-30" },
        ),
      "invalid-direction",
    );
    expectTaxErrorCode(
      () =>
        summarizeTaxPeriod(
          [{ id: "bad-dt", date: "2026-02-29", direction: "sale", ...sale1Stub() }],
          { from: "2026-01-01", to: "2026-12-31" },
        ),
      "invalid-date",
    );
    expectTaxErrorCode(
      () =>
        summarizeTaxPeriod(
          [
            {
              id: "bad-cur",
              date: "2026-04-01",
              direction: "sale",
              rate: std20,
              net: parseMoney("100.00", "GBP"),
              tax: parseMoney("20.00", "EUR"),
            },
          ],
          { from: "2026-04-01", to: "2026-06-30" },
        ),
      "currency-mismatch",
    );
  });
});

function sale1Stub() {
  return calculateLineTax({ amount: parseMoney("100.00", "GBP"), rate: std20 });
}
