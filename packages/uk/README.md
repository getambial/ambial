# `@ambial/uk`

United Kingdom country pack for [`@ambial/core`](https://github.com/getambial/ambial/tree/main/packages/core), licensed under **MIT**.

```sh
npm install @ambial/core @ambial/uk
```

`@ambial/uk` depends only on `@ambial/core` and contains no UI framework, schema library, database or network dependencies.

## What is included

- **`@ambial/uk`** (`ukCountryPack`): complete `CountryPack` descriptor ready to register with `createCountryPackRegistry` from `@ambial/core/country`.
- **`@ambial/uk/charts`**: default Charts of Accounts for UK private limited companies (`ukLtdChartOfAccounts`) and UK sole traders (`ukSoleTraderChartOfAccounts`), including contra-accounts for accumulated depreciation, sales discounts, dividends and owner's drawings.
- **`@ambial/uk/vat`**: HMRC UK VAT schedule (`ukVatSchedule`, `ukVatRates`) and `calculateUkVatReturn` for HMRC VAT Return Boxes 1 to 9 per HMRC VAT Notice 700/12 (exact pence in Boxes 1 to 5, whole pounds truncated towards zero in Boxes 6 to 9, imported-services and domestic reverse charge, blocked input VAT, and Northern Ireland EU goods supply/acquisition boxes).
- **`@ambial/uk/fields`**: data-only `FieldSpec` descriptors and pure normalisers/validators for UK postcodes (BS 7666 / Royal Mail), Companies House registration numbers, UK VAT registration numbers (HMRC Modulus 97 and Modulus 97-55 check digits), Unique Taxpayer References (UTR), sort codes and 8-digit bank account numbers.

```ts
import { parseMoney } from "@ambial/core/money";
import { calculateLineTax } from "@ambial/core/tax";
import { calculateUkVatReturn, ukVatRates } from "@ambial/uk/vat";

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

## Licence

`@ambial/uk` is licensed under the [MIT License](LICENSE).
