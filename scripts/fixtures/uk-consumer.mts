import { createCountryPackRegistry } from "@ambial/core/country";
import { parseMoney } from "@ambial/core/money";
import { calculateLineTax } from "@ambial/core/tax";
import { ukCountryPack } from "@ambial/uk";
import { ukLtdChartOfAccounts, ukSoleTraderChartOfAccounts } from "@ambial/uk/charts";
import { ukPostcodeField, validateUkVatNumber } from "@ambial/uk/fields";
import { calculateUkVatReturn, ukVatRates } from "@ambial/uk/vat";

const registry = createCountryPackRegistry([ukCountryPack]);
if (registry.get("GB")?.defaultCurrency !== "GBP") {
  throw new Error("Expected GB country pack in registry.");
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
if (!validateUkVatNumber("123 4567 82").valid) {
  throw new Error("Expected valid UK VAT checksum.");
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
