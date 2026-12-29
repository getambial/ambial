import type { CountryPack } from "@ambial/core/country";
import { ukLtdChartOfAccounts, ukSoleTraderChartOfAccounts } from "./charts.ts";
import { ukFields } from "./fields.ts";
import { ukVatSchedule } from "./vat.ts";

export * from "./charts.ts";
export * from "./fields.ts";
export * from "./vat.ts";

export const gbCountryPack: CountryPack = Object.freeze({
  countryCode: "GB",
  name: "United Kingdom",
  defaultCurrency: "GBP",
  defaultLocale: "en-GB",
  defaultFiscalYearEnd: Object.freeze({ month: 3, day: 31 }),
  entityTypes: Object.freeze([
    Object.freeze({
      id: "uk-ltd",
      label: "Private limited company (Ltd)",
      defaultChartOfAccounts: ukLtdChartOfAccounts,
    }),
    Object.freeze({
      id: "uk-sole-trader",
      label: "Sole trader",
      defaultChartOfAccounts: ukSoleTraderChartOfAccounts,
    }),
  ]),
  taxSchedule: ukVatSchedule,
  fields: ukFields,
});
