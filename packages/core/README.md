# `@ambial/core`

Zero-dependency, framework-independent accounting primitives for TypeScript and JavaScript, extracted from [Ambial](https://github.com/getambial/ambial) and licensed under **MIT**.

```sh
npm install @ambial/core
```

> **Note**: `@ambial/core` is currently in `0.x` while Ambial adds VAT and additional country rules; minor versions may include API changes.

`@ambial/core` has no runtime dependencies and never touches UI, databases, networks or provider APIs. Import domain modules through explicit package subpaths (`@ambial/core/money`, `@ambial/core/ledger`, `@ambial/core/tax`, `@ambial/core/fx`, `@ambial/core/country`, `@ambial/core/invoices`, `@ambial/core/expenses`, `@ambial/core/reporting`, `@ambial/core/exchanges`, `@ambial/core/loans`).

## `@ambial/core/money`

Represents signed amounts as exact `bigint` minor units across 49 ISO 4217 currencies (including 0-decimal currencies such as `JPY`/`KRW`, 2-decimal currencies such as `GBP`/`EUR`/`USD`/`CAD`/`CHF`, and 3-decimal currencies such as `KWD`/`BHD`). Never converts monetary values through floating-point numbers.

Includes `createMoney`, `zeroMoney`, `parseMoney`, `moneyDecimal`, `serializeMoney`, `deserializeMoney`, `addMoney`, `subtractMoney`, `negateMoney`, `absMoney`, `compareMoney`, `allocateMoney` (penny-exact distribution across integer ratios), and `multiplyMoney` (exact rational multiplication with explicit rounding modes: `half-away-from-zero`, `half-even`, `floor`, `ceil`, `trunc`).

```ts
import {
  addMoney,
  allocateMoney,
  moneyDecimal,
  parseMoney,
  serializeMoney,
} from "@ambial/core/money";

allocateMoney(parseMoney("100.00", "GBP"), [1, 1, 1]).map(moneyDecimal);
// ["33.34", "33.33", "33.33"]

moneyDecimal(parseMoney("1500", "JPY"));
// "1500"

serializeMoney(parseMoney("123.45", "GBP"));
// { currency: 'GBP', minorUnits: '12345' }

addMoney(parseMoney("200.00", "GBP"), parseMoney("-100.00", "GBP"));
// { currency: 'GBP', minorUnits: 10000n }
```

`addMoney` adds amounts of one currency exactly. It throws when currencies differ, because unlike currencies need an explicit valuation first.

Decimal input accepts an optional minus sign, a whole part without leading zeroes, and up to the currency's ISO 4217 fractional digits (0 for currencies like `JPY`/`KRW`, 2 for `GBP`/`EUR`/`USD`, 3 for `KWD`/`BHD`). Currency codes are uppercase. Extra precision is rejected, never rounded.

Use `moneyDecimal(amount)` for a signed, exact decimal string. Use the core currency catalogue (`currencies`, `currencySymbols`, `currencyDecimals`, `isCurrency`) for supported codes, symbols and decimal places.

## `@ambial/core/ledger`

Country-agnostic double-entry accounting engine built directly on `@ambial/core/money`:

- `createChartOfAccounts`: typed accounts (`asset`, `liability`, `equity`, `income`, `expense`), optional contra-account `normalBalance` overrides, currency constraints, and acyclic parent hierarchies.
- `createJournalEntry` & `reverseJournalEntry`: immutable journal entries enforcing `sum(debits) === sum(credits)` independently for every currency.
- `accountLedger`, `trialBalance`, `incomeStatement`, `balanceSheet`, and `createClosingEntry`: derived financial statements and year-end retained earnings close per currency.

```ts
import {
  balanceSheet,
  createChartOfAccounts,
  createJournalEntry,
  trialBalance,
} from "@ambial/core/ledger";
import { parseMoney } from "@ambial/core/money";

const chart = createChartOfAccounts([
  { id: "bank", code: "1000", name: "Bank", type: "asset", currency: "GBP" },
  { id: "sales", code: "4000", name: "Sales", type: "income" },
]);

const entry = createJournalEntry(chart, {
  id: "je-1",
  date: "2026-04-01",
  description: "Client invoice settled",
  lines: [
    { accountId: "bank", direction: "debit", amount: parseMoney("1200.00", "GBP") },
    { accountId: "sales", direction: "credit", amount: parseMoney("1200.00", "GBP") },
  ],
});

trialBalance(chart, [entry], "2026-04-30").byCurrency[0]?.balanced; // true
balanceSheet(chart, [entry], "2026-04-30").byCurrency[0]?.balanced; // true
```

## `@ambial/core/tax`

Country-agnostic tax calculation and period aggregation built on `@ambial/core/money`:

- `createTaxRate` & `createTaxSchedule`: exact decimal percentages and treatments (`standard`, `reduced`, `zero`, `exempt`, `reverse-charge`, `outside-scope`) with default input-tax recoverability.
- `calculateLineTax` & `calculateDocumentTax`: exclusive and inclusive tax calculations preserving `net + tax === gross`, supporting both `per-line` and `per-rate` group rounding as well as reverse-charge self-assessment.
- `summarizeTaxPeriod`: per-currency period aggregation separating in-scope sales/purchases, output tax, recoverable vs non-recoverable input tax, reverse charge, outside-scope totals, and net tax payable.

```ts
import { parseMoney } from "@ambial/core/money";
import { calculateLineTax, createTaxRate } from "@ambial/core/tax";

const standard = createTaxRate({
  id: "std-20",
  code: "STD20",
  name: "Standard 20%",
  percentage: "20",
  treatment: "standard",
});

calculateLineTax({ amount: parseMoney("10.00", "GBP"), rate: standard, mode: "inclusive" });
// net: £8.33, tax: £1.67, gross: £10.00
```

## `@ambial/core/fx`

Provider-agnostic multi-currency FX rate table, exact conversion, and realised/unrealised FX accounting:

- `createFxRateTable`: validates daily observations and resolves identity, direct, exact rational inverse, and 2-leg pivot-triangulated rates within a configurable staleness window.
- `convertMoney` & `tryConvertMoney`: exact `bigint` conversion scaled across 0-, 2-, and 3-decimal ISO 4217 currencies with explicit rounding modes and full rate audit trails.
- `realizedFxGainLoss`, `realizedFxFromTable`, and `unrealizedFxRevaluation`: exact settlement FX gain/loss for receivables/payables and period-end mark-to-market revaluation for open foreign monetary positions.

```ts
import { convertMoney, createFxRateTable } from "@ambial/core/fx";
import { moneyDecimal, parseMoney } from "@ambial/core/money";

const table = createFxRateTable([
  { date: "2026-03-31", from: "EUR", to: "GBP", rate: "0.90" },
  { date: "2026-03-31", from: "EUR", to: "USD", rate: "1.125" },
]);

moneyDecimal(
  convertMoney(table, parseMoney("100.00", "USD"), "GBP", "2026-03-31", {
    pivotCurrencies: ["EUR"],
  }).converted,
);
// "80.00"
```

## `@ambial/core/country`

Data-only `CountryPack`, `CountryEntityType`, `EntityCapabilities`, `TaxSystem` (`"vat" | "sales-tax" | "none"`) and `FieldSpec` contracts plus `createCountryPackRegistry` for registering country packs (such as `@ambial/countries/gb`) per ISO 3166-1 alpha-2 country code without UI, role or schema library dependencies.

- Each entity type declares a lowercase kebab-case `id`, universal accounting primitives (`directorLoan`, `dividends`, `ownerEquity`), an optional entity-specific `defaultFiscalYearEnd` (resolved via `getDefaultFiscalYearEnd(countryCode, entityTypeId?)`, falling back to the pack default), and its `defaultChartOfAccounts()`.
- Packs and entity types may declare namespaced country-specific module identifiers (`<cc>:<kebab-case-id>`, for example `"gb:vat-return"`, `"nl:btw-return"`, `"nl:urencriterium"`, `"de:datev-export"`). `createCountryPackRegistry` validates namespace ownership and uniqueness and exposes `getModules(countryCode, entityTypeId?)` and `hasModule(countryCode, moduleId, entityTypeId?)`.

> **Breaking change:** `CountryPack` now requires `taxSystem` (`"vat" | "sales-tax" | "none"`) and each `CountryEntityType` now requires `capabilities`. Existing custom packs must add both fields:
>
> ```ts
> // Before
> const pack: CountryPack = {
>   countryCode: "GB",
>   // ...
>   entityTypes: [{ id: "uk-ltd", label: "UK limited company", defaultChartOfAccounts }],
> };
>
> // After
> const pack: CountryPack = {
>   countryCode: "GB",
>   taxSystem: "vat",
>   modules: ["gb:vat-return"],
>   // ...
>   entityTypes: [
>     {
>       id: "uk-ltd",
>       label: "UK limited company",
>       defaultChartOfAccounts,
>       capabilities: { directorLoan: true, dividends: true, ownerEquity: false },
>     },
>   ],
> };
> ```

## `@ambial/core/invoices`

`@ambial/core/invoices` owns line and section amounts, per-line rounding, optional per-line indirect tax (`InvoiceLineTax`, live `invoiceTaxSummary` using per-rate document tax rounding, and stored-total parsers `invoiceNetAmount` / `invoiceTaxAmount`), issue validation and payment matching. `invoiceTotals` reports net `issuedIncome` while keeping `outstanding` and `overdue` receivables at the gross payable total.

> **Breaking changes:** `InvoiceTerms.currency` is now required (no implicit `"GBP"` default), `lineAmount(line, currency)` and `sectionAmount(section, currency)` require an explicit `Currency`, `validateBillingCustomer` preserves optional `vatNumber` and `companyNumber`, and `BalanceEvent` uses vendor-neutral `"processor-payout-net"` instead of `"stripe-payout-net"`.

Invoice input validation throws `InvoiceValidationError` with a stable `InvoiceValidationCode` and interpolation `values` where needed. Existing English `Error.message` diagnostics remain available to standalone consumers. The web application translates codes at its display boundary. `parseMoney` rejects invalid decimal input with `MoneyInputError`, a `TypeError` subclass with a stable `decimal-type` or `decimal-format` code. Currency and internal representation diagnostics retain their existing error contracts.

`@ambial/core/expenses` provides expense settlement eligibility and exact performance totals. Each company manages its category catalogue in the web application. `expenseAmount` returns the positive full wallet debit for a negative `card-payment`, eligible `bank-transfer` or separately charged `bank-fee` movement; other movements return `null`. `cardExpenseAmount` retains its card-only contract. Source parsing and embedded fee evidence remain with the import adapter. For example, a standalone GBP -5.00 fee produces a GBP 5.00 expense, even when the statement's separate fee field is zero. An exchange carrying fee evidence remains a transfer and does not produce an expense through this helper.

```ts
import { cardExpenseAmount, expensePerformance } from "@ambial/core/expenses";
import { parseMoney } from "@ambial/core/money";

const expenses = cardExpenseAmount("card-payment", parseMoney("-12.34", "GBP"));
if (expenses) {
  expensePerformance(parseMoney("100.00", "GBP"), expenses);
  // { income: GBP 10000n, expenses: GBP 1234n, profit: GBP 8766n }
}
```

Performance subtracts expenses from income in the same currency. Unlike currencies require an explicit valuation before calling it.

`@ambial/core/reporting` calculates income, approved expenses and profit per currency from supplied records. It accepts serialised amounts, so a client can pass records received as JSON. Its `balanceSheet(events, currency)` function accepts recorded activity through a cutoff date in a single currency. Each balance line includes signed contributions that link back to its source events. Supply positive amounts and use the event kind to indicate direction. Optional `taxAmount` on invoice, credit-note, expense and refund events splits indirect tax into `tax-payable` / `tax-receivable` control lines (settled via `tax-control-payment` and `tax-control-refund`) while posting only the net amount to `earnings`. Credit notes (`credit-note`) reduce `receivables`, `earnings`, and tax control (moving net negative tax control to `tax-receivable`); any negative net receivable per customer (such as a credit note on a paid invoice or an advance payment) moves to the `customer-credits` liability and can be settled in cash with `customer-refund`. Sole-trader or owner equity movements use `owner-capital` (positive equity) and `owner-drawings` (emitted as negative contra-equity so total equity sums `owner-capital + owner-drawings + earnings` directly without touching `earnings`). Pass a stable `walletId` for bank movements, a stable `customerId` for invoices, credit notes, invoice payments and customer refunds, and a stable `payerId` for director movements. Omitting an ID groups those events together. Wallet overdrafts, customer credit liabilities and amounts owed by individual directors are calculated per counterparty before accounts are combined. The caller supplies complete activity and checks opening balances and currency coverage.

`valueProfitAndLoss(entries, targetCurrency, rates, options?)` converts invoice income, bank expenses and personal expenses into one reporting currency without changing their original amounts. Supply raw `FxRateInput` observations (`{ date, from, to, rate, source? }`) or direct `ReportingRate` records with calendar dates as `YYYY-MM-DD` and positive decimal rates. Derived `ReportingRate` summaries (`method: "inverse" | "triangulated"`) are rejected if passed back as inputs so display-rounded rates cannot re-enter monetary calculations; pass the raw observations (`rate.legs`) instead. Conversion routes through `@ambial/core/fx`, using the latest observation on or before each entry's date (up to `maxAgeDays`, default 7), supporting exact reciprocal inversion and optional same-day pivot triangulation (`pivotCurrencies`, such as `["EUR"]`) with zero intermediate rounding and single final half-away-from-zero rounding per entry. It retains the effective observation date, source URL, resolution method and underlying legs with each converted entry. An amount already in the target currency needs no rate.

Conversion uses exact rational arithmetic and rounds each entry to the nearest minor unit, with ties away from zero, before adding totals. At a rate of 0.5, two entries of EUR 0.01 each become GBP 0.01 each, totalling GBP 0.02. A signed correction of EUR -0.01 becomes GBP -0.01. Missing, future or older rates leave that entry's conversion `null` and increment `missingCount`. Only the affected income or expense subtotal becomes `null`; profit requires both subtotals. Empty input produces zero totals. Rates must be unique for each date and ordered currency pair, even when duplicate values agree. The core accepts supplied rates without fetching or choosing a provider.

`valueCashBalances(balances, asOf, targetCurrency, rates, options?)` values signed wallet closing balances at one cutoff date, using the same `@ambial/core/fx` rate resolution, exact per-wallet rounding and provenance retention as profit and loss. Each input has an `id` and serialised `amount`. For example, GBP 100.00 plus EUR 200.00 at GBP 0.85 per EUR gives GBP 270.00. Negative balances reduce the total. A zero balance converts to zero without a rate; a missing rate for a nonzero balance makes the total `null`. The caller establishes the wallet closing balances and coverage; empty input returns zero and does not prove that bank evidence exists.

`@ambial/core/exchanges` pairs imported currency exchange legs after an adapter identifies them as exchanges. `pairExchangeLegs` requires exactly two legs with the same provider and source reference, the same completion date, opposite nonzero wallet movements in different currencies, and reciprocal signed original and payment amounts. It returns counterpart IDs in a map. For example, an EUR -100.00 payment and a GBP 83.00 payment pair when each original amount matches the other payment. A GBP 82.00 wallet credit retains its fee without changing the pairing or recording an expense. One-sided or incompatible evidence stays unpaired until complete, matching evidence is supplied. Callers must supply the complete set from one company, with unique row IDs, before filtering or pagination.

`@ambial/core/loans` previews a repayment from a signed withdrawal, the balance on its date and the lowest balance from that date onward. An earlier repayment must leave enough funds to cover later repayments in the same currency.

## Licence

`@ambial/core` is licensed under the [MIT License](LICENSE). The full Ambial web application in this repository is licensed separately under AGPL-3.0-only.

Run `node scripts/check-core-package.mjs` from the repository root to pack the library, install it in a temporary project and exercise all public entry points.
