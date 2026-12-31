import { createCountryPackRegistry } from "@ambial/core/country";
import { parseMoney } from "@ambial/core/money";
import { calculateLineTax } from "@ambial/core/tax";
import {
  allCountryPacks,
  createDefaultCountryPackRegistry,
  gbCountryPack as rootGbCountryPack,
} from "@ambial/countries";
import { gbCountryPack, ukVatSchedule } from "@ambial/countries/gb";
import { ukLtdChartOfAccounts, ukSoleTraderChartOfAccounts } from "@ambial/countries/gb/charts";
import { ukPostcodeField, validateUkUtr, validateUkVatNumber } from "@ambial/countries/gb/fields";
import { calculateUkVatReturn, ukVatRates } from "@ambial/countries/gb/vat";

const defaultRegistry = createDefaultCountryPackRegistry();
if (
  defaultRegistry.get("GB")?.defaultCurrency !== "GBP" ||
  defaultRegistry.get("GB")?.taxSystem !== "vat" ||
  !defaultRegistry.hasModule("GB", "gb:vat-return") ||
  defaultRegistry.getDefaultFiscalYearEnd("GB", "uk-ltd")?.month !== 3 ||
  defaultRegistry.getDefaultFiscalYearEnd("GB", "uk-sole-trader")?.month !== 4 ||
  defaultRegistry.getDefaultFiscalYearEnd("GB", "uk-sole-trader")?.day !== 5
) {
  throw new Error(
    "Expected GB pack, VAT system, fiscal year ends, and gb:vat-return module in default registry.",
  );
}
if (allCountryPacks.length !== 1) {
  throw new Error("Expected 1 country pack.");
}
const manualRegistry = createCountryPackRegistry([gbCountryPack]);
if (!manualRegistry.has("GB") || rootGbCountryPack.countryCode !== "GB") {
  throw new Error("Expected GB country pack in manual registry.");
}
if (!ukVatSchedule.has("uk-std-20")) {
  throw new Error("Expected UK standard VAT rate re-exported from @ambial/countries/gb.");
}
if (!ukLtdChartOfAccounts().has("director-loan")) {
  throw new Error("Expected director-loan in UK Ltd chart.");
}
if (!ukSoleTraderChartOfAccounts().has("owner-drawings")) {
  throw new Error("Expected owner-drawings in UK Sole Trader chart.");
}
if (!ukPostcodeField.validate("sw1a1aa").valid) {
  throw new Error("Expected valid UK postcode.");
}
if (!validateUkVatNumber("GB364698938").valid) {
  throw new Error("Expected valid post-2009 UK VAT checksum.");
}
if (!validateUkUtr("22345 67890").valid) {
  throw new Error("Expected valid UK UTR checksum.");
}

const sale = calculateLineTax({
  amount: parseMoney("1000.99", "GBP"),
  rate: ukVatRates.standard20,
});
const vatReturn = calculateUkVatReturn(
  [{ id: "s1", date: "2026-04-15", direction: "sale", ...sale }],
  { from: "2026-04-01", to: "2026-06-30" },
);
if (
  vatReturn.boxes.box1VatDueSales.minorUnits !== 20020n ||
  vatReturn.boxes.box6TotalValueSalesExVat !== 1000n
) {
  throw new Error("Unexpected HMRC VAT return box values.");
}
