# `@ambial/countries`

Country accounting packs for [`@ambial/core`](https://github.com/getambial/ambial/tree/main/packages/core), organised by lowercase ISO 3166-1 alpha-2 country code and licensed under **MIT**.

```sh
npm install @ambial/core @ambial/countries
```

`@ambial/countries` depends only on `@ambial/core` and contains no UI framework, schema library, database or network dependencies. Import only the country subpaths you need, or import `createDefaultCountryPackRegistry` from `@ambial/countries` to load all built-in packs.

## Supported countries

### United Kingdom (`@ambial/countries/gb`)

- **`@ambial/countries/gb`** (`gbCountryPack`): complete `CountryPack` descriptor (`GB`, `GBP`, `en-GB`, default fiscal year ends 31 March for `uk-ltd` and 5 April for `uk-sole-trader`, `taxSystem: "vat"`, module `"gb:vat-return"`, and entity capabilities for `uk-ltd` and `uk-sole-trader`) and re-exports of all GB subpaths.
- **`@ambial/countries/gb/charts`**: default Charts of Accounts for UK private limited companies (`ukLtdChartOfAccounts`) and UK sole traders (`ukSoleTraderChartOfAccounts`), including contra-accounts for accumulated depreciation, sales discounts, dividends and owner's drawings.
- **`@ambial/countries/gb/vat`**: HMRC UK VAT schedule (`ukVatSchedule`, `ukVatRates`) and `calculateUkVatReturn` for HMRC VAT Return Boxes 1 to 9 per HMRC VAT Notice 700/12 (exact pence in Boxes 1 to 5, whole pounds truncated towards zero in Boxes 6 to 9, imported-services and domestic reverse charge, Notice 741A B2B exported services, blocked input VAT, and Northern Ireland EU Boxes 2, 8 and 9).
- **`@ambial/countries/gb/fields`**: data-only `FieldSpec` descriptors and pure normalisers/validators for UK postcodes (BS 7666 / Royal Mail), Companies House registration numbers, UK VAT registration numbers (HMRC Modulus 97 and Modulus 97-55 check digits), Unique Taxpayer References (HMRC Modulus 11 check digit), sort codes and 8-digit bank account numbers.

```ts
import { parseMoney } from "@ambial/core/money";
import { calculateLineTax } from "@ambial/core/tax";
import { calculateUkVatReturn, ukVatRates } from "@ambial/countries/gb/vat";

const sale = calculateLineTax({
  amount: parseMoney("5000.00", "GBP"),
  rate: ukVatRates.standard20,
});

const vatReturn = calculateUkVatReturn(
  [{ id: "inv-1", date: "2026-04-15", direction: "sale", ...sale }],
  { from: "2026-04-01", to: "2026-06-30" },
);

vatReturn.boxes.box1VatDueSales; // GBP £1,000.00
vatReturn.boxes.box6TotalValueSalesExVat; // 5000n (whole pounds)
```

## Multi-country registry and country-specific modules

Each country pack declares universal entity capabilities (`directorLoan`, `dividends`, `ownerEquity`), a `taxSystem` (`"vat"`, `"sales-tax"` or `"none"`), and optional namespaced `modules` at the pack or entity level (`<cc>:<module-id>`). Country-specific features (such as `"gb:vat-return"`, or future `"nl:btw-return"`, `"nl:kor"`, `"nl:urencriterium"`, `"de:datev-export"` or `"us:1099"`) are declared inside their own pack without modifying `@ambial/core` or other country packs.

```ts
import { createDefaultCountryPackRegistry } from "@ambial/countries";

const registry = createDefaultCountryPackRegistry();
const gb = registry.get("GB");
registry.hasModule("GB", "gb:vat-return"); // true
```

## Licence

`@ambial/countries` is licensed under the [MIT License](LICENSE).
