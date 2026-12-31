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
  taxSystem: "vat",
  entityTypes: Object.freeze([
    Object.freeze({
      id: "uk-ltd",
      label: "Private limited company (Ltd)",
      defaultChartOfAccounts: ukLtdChartOfAccounts,
      capabilities: Object.freeze({
        directorLoan: true,
        dividends: true,
        ownerEquity: false,
      }),
      modules: Object.freeze([]),
    }),
    Object.freeze({
      id: "uk-sole-trader",
      label: "Sole trader",
      defaultChartOfAccounts: ukSoleTraderChartOfAccounts,
      capabilities: Object.freeze({
        directorLoan: false,
        dividends: false,
        ownerEquity: true,
      }),
      modules: Object.freeze([]),
    }),
  ]),
  taxSchedule: ukVatSchedule,
  fields: ukFields,
  modules: Object.freeze(["gb:vat-return"]),
});
