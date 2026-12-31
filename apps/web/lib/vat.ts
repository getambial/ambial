import type { CountryPackRegistry } from "@ambial/core/country";
import type { InvoiceLineTax } from "@ambial/core/invoices";
import type { Currency, Money, SerializedMoney } from "@ambial/core/money";
import { calculateLineTax, type TaxRate, type TaxSchedule } from "@ambial/core/tax";
import type { UkVatReturnDirection } from "@ambial/countries/gb";
import { countryPackRegistry } from "./country-packs";
import type { ReportPeriod } from "./reports";

export type VatSettings = {
  registered: boolean;
  effectiveFrom: string | null;
};

export type ExpenseVatBreakdown = {
  vatRateId: string;
  vatRateCode: string;
  vatRateName: string;
  vatRatePercentage: string;
  vatTreatment: TaxRate["treatment"];
  vatRecoverable: boolean;
  netMinorUnits: string;
  vatMinorUnits: string;
  reverseChargeVatMinorUnits: string;
};

export function isIsoCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function isVatSettings(value: unknown): value is VatSettings {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.registered !== "boolean") return false;
  if (candidate.effectiveFrom === null) return true;
  if (!candidate.registered) return false;
  return isIsoCalendarDate(candidate.effectiveFrom);
}

export function getCountryTaxSchedule(
  countryCode: string | null | undefined,
  registry: CountryPackRegistry = countryPackRegistry,
): TaxSchedule | undefined {
  if (!countryCode) return undefined;
  return registry.get(countryCode.trim().toUpperCase())?.taxSchedule;
}

export function getCountryVatRates(
  countryCode: string | null | undefined,
  registry: CountryPackRegistry = countryPackRegistry,
): readonly TaxRate[] {
  return getCountryTaxSchedule(countryCode, registry)?.rates ?? [];
}

export function getCountryVatRate(
  countryCode: string | null | undefined,
  rateId: string | null | undefined,
  registry: CountryPackRegistry = countryPackRegistry,
): TaxRate | undefined {
  if (!rateId) return undefined;
  return getCountryTaxSchedule(countryCode, registry)?.get(rateId);
}

export function defaultSalesVatRate(
  countryCode: string | null | undefined,
  registry: CountryPackRegistry = countryPackRegistry,
): TaxRate | undefined {
  const rates = getCountryVatRates(countryCode, registry);
  return rates.find((rate) => rate.treatment === "standard") ?? rates[0];
}

export function toInvoiceLineTax(rate: TaxRate): InvoiceLineTax {
  return {
    rateId: rate.id,
    code: rate.code,
    name: rate.name,
    percentage: rate.percentage,
    treatment: rate.treatment,
  };
}

/**
 * Splits a bank or personal expense payment into net, supplier VAT, and self-assessed reverse-charge VAT.
 * Reverse-charge purchases are treated as tax-exclusive because the supplier did not charge UK VAT on
 * the bank debit; all other treatments extract VAT from the gross amount paid (`tax-inclusive`).
 */
export function computeExpenseVat(gross: Money, rate: TaxRate): ExpenseVatBreakdown {
  const mode = rate.treatment === "reverse-charge" ? "exclusive" : "inclusive";
  const result = calculateLineTax({
    amount: gross,
    rate,
    mode,
    rounding: "half-away-from-zero",
  });
  return {
    vatRateId: rate.id,
    vatRateCode: rate.code,
    vatRateName: rate.name,
    vatRatePercentage: rate.percentage,
    vatTreatment: rate.treatment,
    vatRecoverable: rate.recoverable,
    netMinorUnits: result.net.minorUnits.toString(),
    vatMinorUnits: result.tax.minorUnits.toString(),
    reverseChargeVatMinorUnits: result.reverseChargeTax.minorUnits.toString(),
  };
}

export type VatReturnAuditEntry = {
  id: string;
  sourceKind: "invoice" | "credit-note" | "bank-expense" | "personal-expense";
  sourceId: string;
  label: string;
  date: string;
  direction: "sale" | "purchase";
  rateId: string;
  rateName: string;
  treatment: TaxRate["treatment"];
  originalCurrency: Currency;
  netGbp: SerializedMoney;
  vatGbp: SerializedMoney;
  reverseChargeVatGbp: SerializedMoney;
  b2bExportedService?: boolean;
  fxRateDate?: string;
};

export type VatReturnUnratedItem = {
  sourceKind: "invoice" | "credit-note" | "bank-expense" | "personal-expense";
  id: string;
  label: string;
  date: string;
  amount: SerializedMoney;
};

export type VatReturnMissingFxItem = {
  sourceKind: "invoice" | "credit-note" | "bank-expense" | "personal-expense";
  id: string;
  label: string;
  date: string;
  currency: Currency;
};

export type UkVatReturnView = {
  period: ReportPeriod;
  countryCode: string | null;
  vatRegistered: boolean;
  vatEffectiveFrom: string | null;
  boxes: {
    box1VatDueSales: SerializedMoney;
    box2VatDueAcquisitions: SerializedMoney;
    box3TotalVatDue: SerializedMoney;
    box4VatReclaimedCurrPeriod: SerializedMoney;
    box5NetVatDue: SerializedMoney;
    box6TotalValueSalesExVat: string;
    box7TotalValuePurchasesExVat: string;
    box8TotalValueGoodsSuppliedExVat: string;
    box9TotalAcquisitionsExVat: string;
  };
  netVatSigned: SerializedMoney;
  direction: UkVatReturnDirection;
  exactNetTotals: {
    box6SalesNet: SerializedMoney;
    box7PurchasesNet: SerializedMoney;
    box8EuNiGoodsSuppliedNet: SerializedMoney;
    box9EuNiAcquisitionsNet: SerializedMoney;
    outsideScopeSalesNet: SerializedMoney;
    outsideScopePurchasesNet: SerializedMoney;
    nonRecoverableInputVat: SerializedMoney;
  };
  entries: VatReturnAuditEntry[];
  unratedItems: VatReturnUnratedItem[];
  missingFxItems: VatReturnMissingFxItem[];
  pendingReviewCount: number;
};
