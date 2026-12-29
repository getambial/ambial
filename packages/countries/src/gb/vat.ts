import { type Money, createMoney, divideWithRounding } from "@ambial/core/money";
import {
  type TaxPeriod,
  type TaxPeriodEntry,
  type TaxRate,
  type TaxSchedule,
  createTaxSchedule,
  summarizeTaxPeriod,
} from "@ambial/core/tax";

export type UkVatValidationCode =
  | "currency-mismatch"
  | "invalid-reverse-charge-scope"
  | "invalid-eu-ni-flag"
  | "invalid-b2b-export-flag";

export class UkVatValidationError extends Error {
  constructor(
    public readonly code: UkVatValidationCode,
    message: string,
  ) {
    super(message);
    this.name = "UkVatValidationError";
  }
}

/**
 * Standard HMRC UK VAT rate schedule.
 */
export const ukVatSchedule: TaxSchedule = createTaxSchedule([
  {
    id: "uk-std-20",
    code: "STD20",
    name: "Standard rate (20%)",
    percentage: "20",
    treatment: "standard",
  },
  {
    id: "uk-red-5",
    code: "RED5",
    name: "Reduced rate (5%)",
    percentage: "5",
    treatment: "reduced",
  },
  {
    id: "uk-zero",
    code: "ZERO",
    name: "Zero rated (0%)",
    percentage: "0",
    treatment: "zero",
  },
  {
    id: "uk-exempt",
    code: "EXEMPT",
    name: "Exempt",
    percentage: "0",
    treatment: "exempt",
  },
  {
    id: "uk-rc-20",
    code: "RC20",
    name: "Reverse charge (20%)",
    percentage: "20",
    treatment: "reverse-charge",
  },
  {
    id: "uk-rc-5",
    code: "RC5",
    name: "Reverse charge (5%)",
    percentage: "5",
    treatment: "reverse-charge",
  },
  {
    id: "uk-oos",
    code: "OOS",
    name: "Outside the scope of UK VAT",
    percentage: "0",
    treatment: "outside-scope",
  },
]);

function requireRate(id: string): TaxRate {
  const rate = ukVatSchedule.get(id);
  if (!rate) throw new Error(`Missing UK VAT rate: ${id}`);
  return rate;
}

export type UkVatRates = Readonly<{
  standard20: TaxRate;
  reduced5: TaxRate;
  zero: TaxRate;
  exempt: TaxRate;
  reverseCharge20: TaxRate;
  reverseCharge5: TaxRate;
  outsideScope: TaxRate;
}>;

export const ukVatRates: UkVatRates = Object.freeze({
  standard20: requireRate("uk-std-20"),
  reduced5: requireRate("uk-red-5"),
  zero: requireRate("uk-zero"),
  exempt: requireRate("uk-exempt"),
  reverseCharge20: requireRate("uk-rc-20"),
  reverseCharge5: requireRate("uk-rc-5"),
  outsideScope: requireRate("uk-oos"),
});

/**
 * Under HMRC VAT Notice 700/12:
 * - "imported-services" (default): reverse-charge purchase net is included in BOTH Box 6 and Box 7.
 * - "domestic" (e.g. UK CIS construction reverse charge): customer includes net in Box 7 only, not Box 6.
 */
export type UkReverseChargeScope = "imported-services" | "domestic";

export type UkVatReturnEntry = TaxPeriodEntry & {
  /** Applies to reverse-charge purchases (defaults to "imported-services"). */
  reverseChargeScope?: UkReverseChargeScope;
  /** Northern Ireland goods dispatched to an EU Member State (Box 8). */
  euNiGoodsSupply?: boolean;
  /** Northern Ireland goods acquired from an EU Member State (Box 2 VAT & Box 9 net). */
  euNiAcquisition?: boolean;
  /**
   * B2B services supplied to overseas business customers outside the scope of UK VAT under
   * HMRC VAT Notice 741A. Unlike non-supply outside-scope items (such as wages or dividends),
   * HMRC VAT Notice 700/12 requires these net values to be included in Box 6.
   */
  b2bExportedService?: boolean;
};

export type UkVatReturnBoxes = Readonly<{
  /** Box 1: VAT due in the period on sales and other outputs (exact pence). */
  box1VatDueSales: Money<"GBP">;
  /** Box 2: VAT due in the period on acquisitions of goods made in Northern Ireland from EU Member States (exact pence). */
  box2VatDueAcquisitions: Money<"GBP">;
  /** Box 3: Total VAT due (Box 1 + Box 2, exact pence). */
  box3TotalVatDue: Money<"GBP">;
  /** Box 4: VAT reclaimed in the period on purchases and other inputs (exact pence). */
  box4VatReclaimedCurrPeriod: Money<"GBP">;
  /** Box 5: Net VAT to pay to HMRC or reclaim (non-negative magnitude per HMRC MTD API, exact pence). */
  box5NetVatDue: Money<"GBP">;
  /** Box 6: Total value of sales and all other outputs excluding VAT (whole pounds, truncated towards zero). */
  box6TotalValueSalesExVat: bigint;
  /** Box 7: Total value of purchases and all other inputs excluding VAT (whole pounds, truncated towards zero). */
  box7TotalValuePurchasesExVat: bigint;
  /** Box 8: Total value of dispatches of goods from Northern Ireland to EU Member States excluding VAT (whole pounds). */
  box8TotalValueGoodsSuppliedExVat: bigint;
  /** Box 9: Total value of acquisitions of goods in Northern Ireland from EU Member States excluding VAT (whole pounds). */
  box9TotalAcquisitionsExVat: bigint;
}>;

export type UkVatReturnDirection = "payable" | "reclaimable" | "none";

export type UkVatReturnReport = Readonly<{
  period: TaxPeriod;
  boxes: UkVatReturnBoxes;
  /** Signed Box 3 - Box 4: positive means owed to HMRC, negative means reclaimable. */
  netVatSigned: Money<"GBP">;
  direction: UkVatReturnDirection;
  /** Exact pence totals prior to HMRC whole-pound truncation for Boxes 6-9. */
  exactNetTotals: Readonly<{
    box6SalesNet: Money<"GBP">;
    box7PurchasesNet: Money<"GBP">;
    box8EuNiGoodsSuppliedNet: Money<"GBP">;
    box9EuNiAcquisitionsNet: Money<"GBP">;
    outsideScopeSalesNet: Money<"GBP">;
    outsideScopePurchasesNet: Money<"GBP">;
    nonRecoverableInputVat: Money<"GBP">;
  }>;
}>;

function truncateToWholePounds(pence: bigint): bigint {
  return divideWithRounding(pence, 100n, "trunc");
}

/**
 * Calculates an HMRC UK VAT Return (Boxes 1-9) per HMRC VAT Notice 700/12.
 * All entries must be valued in GBP before calling (convert foreign-currency entries via `@ambial/core/fx`).
 */
export function calculateUkVatReturn(
  entries: readonly UkVatReturnEntry[],
  period: TaxPeriod,
): UkVatReturnReport {
  for (const entry of entries) {
    if (entry.net.currency !== "GBP" || entry.tax.currency !== "GBP") {
      throw new UkVatValidationError(
        "currency-mismatch",
        `UK VAT return entry ${entry.id} must be denominated in GBP`,
      );
    }
    if (entry.reverseChargeTax !== undefined && entry.reverseChargeTax.currency !== "GBP") {
      throw new UkVatValidationError(
        "currency-mismatch",
        `UK VAT return entry ${entry.id} reverse-charge tax must be denominated in GBP`,
      );
    }
    if (
      entry.reverseChargeScope !== undefined &&
      entry.reverseChargeScope !== "imported-services" &&
      entry.reverseChargeScope !== "domestic"
    ) {
      throw new UkVatValidationError(
        "invalid-reverse-charge-scope",
        `Invalid reverseChargeScope on ${entry.id}: ${String(entry.reverseChargeScope)}`,
      );
    }
    if (entry.euNiGoodsSupply !== undefined && typeof entry.euNiGoodsSupply !== "boolean") {
      throw new UkVatValidationError(
        "invalid-eu-ni-flag",
        `euNiGoodsSupply on ${entry.id} must be a boolean`,
      );
    }
    if (entry.euNiAcquisition !== undefined && typeof entry.euNiAcquisition !== "boolean") {
      throw new UkVatValidationError(
        "invalid-eu-ni-flag",
        `euNiAcquisition on ${entry.id} must be a boolean`,
      );
    }
    if (entry.b2bExportedService !== undefined && typeof entry.b2bExportedService !== "boolean") {
      throw new UkVatValidationError(
        "invalid-b2b-export-flag",
        `b2bExportedService on ${entry.id} must be a boolean`,
      );
    }
    if (entry.euNiGoodsSupply && entry.direction !== "sale") {
      throw new UkVatValidationError(
        "invalid-eu-ni-flag",
        `euNiGoodsSupply on ${entry.id} is only valid on sale entries`,
      );
    }
    if (entry.euNiAcquisition && entry.direction !== "purchase") {
      throw new UkVatValidationError(
        "invalid-eu-ni-flag",
        `euNiAcquisition on ${entry.id} is only valid on purchase entries`,
      );
    }
    if (
      (entry.euNiGoodsSupply || entry.euNiAcquisition) &&
      entry.rate.treatment === "outside-scope"
    ) {
      throw new UkVatValidationError(
        "invalid-eu-ni-flag",
        `Northern Ireland EU supply/acquisition entry ${entry.id} cannot use outside-scope treatment`,
      );
    }
    if (entry.reverseChargeScope !== undefined) {
      if (entry.direction !== "purchase" || entry.rate.treatment !== "reverse-charge") {
        throw new UkVatValidationError(
          "invalid-reverse-charge-scope",
          `reverseChargeScope on ${entry.id} is only valid on reverse-charge purchase entries`,
        );
      }
      if (entry.euNiAcquisition) {
        throw new UkVatValidationError(
          "invalid-reverse-charge-scope",
          `reverseChargeScope cannot be combined with euNiAcquisition on ${entry.id}`,
        );
      }
    }
    if (entry.b2bExportedService) {
      if (entry.direction !== "sale" || entry.rate.treatment !== "outside-scope") {
        throw new UkVatValidationError(
          "invalid-b2b-export-flag",
          `b2bExportedService on ${entry.id} is only valid on outside-scope sale entries`,
        );
      }
    }
  }

  // Delegates date, period, duplicate-id, rate-conflict, and treatment validation to @ambial/core/tax.
  const summary = summarizeTaxPeriod(entries, period);
  const gbp = summary.byCurrency[0];

  let box1Minor = gbp ? gbp.outputTax.minorUnits : 0n;
  let box2Minor = 0n;
  const box4Minor = gbp ? gbp.recoverableInputTax.minorUnits : 0n;
  let box6NetMinor = gbp ? gbp.salesNet.minorUnits : 0n;
  const box7NetMinor = gbp ? gbp.purchasesNet.minorUnits : 0n;
  let box8NetMinor = 0n;
  let box9NetMinor = 0n;
  let outsideScopeSalesMinor = gbp ? gbp.outsideScopeSalesNet.minorUnits : 0n;

  for (const entry of entries) {
    if (entry.date < period.from || entry.date > period.to) continue;

    // Notice 741A B2B exported services are outside UK VAT scope (0% VAT) yet belong in Box 6.
    if (entry.b2bExportedService) {
      box6NetMinor += entry.net.minorUnits;
      outsideScopeSalesMinor -= entry.net.minorUnits;
      continue;
    }

    if (entry.rate.treatment === "outside-scope") continue;

    // Imported reverse-charge services net value is added to Box 6 (as well as Box 7).
    if (
      entry.direction === "purchase" &&
      entry.rate.treatment === "reverse-charge" &&
      (entry.reverseChargeScope ?? "imported-services") === "imported-services" &&
      !entry.euNiAcquisition
    ) {
      box6NetMinor += entry.net.minorUnits;
    }

    // Northern Ireland EU goods dispatches -> Box 8
    if (entry.euNiGoodsSupply) {
      box8NetMinor += entry.net.minorUnits;
    }

    // Northern Ireland EU acquisitions -> Box 2 (VAT due on acquisitions) and Box 9 (net value).
    // When booked with reverse-charge treatment, move acquisition VAT from Box 1 to Box 2 so
    // Box 3 (Box 1 + Box 2) is not double-counted.
    if (entry.euNiAcquisition) {
      box9NetMinor += entry.net.minorUnits;
      if (entry.rate.treatment === "reverse-charge") {
        const acqVat = entry.reverseChargeTax?.minorUnits ?? 0n;
        box1Minor -= acqVat;
        box2Minor += acqVat;
      } else {
        box2Minor += entry.tax.minorUnits;
      }
    }
  }

  const box3Minor = box1Minor + box2Minor;
  const netSignedMinor = box3Minor - box4Minor;
  const box5Minor = netSignedMinor < 0n ? -netSignedMinor : netSignedMinor;
  const direction: UkVatReturnDirection =
    netSignedMinor > 0n ? "payable" : netSignedMinor < 0n ? "reclaimable" : "none";

  return Object.freeze({
    period: summary.period,
    boxes: Object.freeze({
      box1VatDueSales: createMoney(box1Minor, "GBP"),
      box2VatDueAcquisitions: createMoney(box2Minor, "GBP"),
      box3TotalVatDue: createMoney(box3Minor, "GBP"),
      box4VatReclaimedCurrPeriod: createMoney(box4Minor, "GBP"),
      box5NetVatDue: createMoney(box5Minor, "GBP"),
      box6TotalValueSalesExVat: truncateToWholePounds(box6NetMinor),
      box7TotalValuePurchasesExVat: truncateToWholePounds(box7NetMinor),
      box8TotalValueGoodsSuppliedExVat: truncateToWholePounds(box8NetMinor),
      box9TotalAcquisitionsExVat: truncateToWholePounds(box9NetMinor),
    }),
    netVatSigned: createMoney(netSignedMinor, "GBP"),
    direction,
    exactNetTotals: Object.freeze({
      box6SalesNet: createMoney(box6NetMinor, "GBP"),
      box7PurchasesNet: createMoney(box7NetMinor, "GBP"),
      box8EuNiGoodsSuppliedNet: createMoney(box8NetMinor, "GBP"),
      box9EuNiAcquisitionsNet: createMoney(box9NetMinor, "GBP"),
      outsideScopeSalesNet: createMoney(outsideScopeSalesMinor, "GBP"),
      outsideScopePurchasesNet: createMoney(
        gbp ? gbp.outsideScopePurchasesNet.minorUnits : 0n,
        "GBP",
      ),
      nonRecoverableInputVat: createMoney(gbp ? gbp.nonRecoverableInputTax.minorUnits : 0n, "GBP"),
    }),
  });
}
