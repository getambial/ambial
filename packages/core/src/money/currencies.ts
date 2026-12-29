export type CurrencySpec = Readonly<{
  code: string;
  decimals: 0 | 2 | 3;
  symbol: string;
}>;

export const ISO_CURRENCIES = Object.freeze({
  AED: Object.freeze({ code: "AED", decimals: 2, symbol: "AED" }),
  ARS: Object.freeze({ code: "ARS", decimals: 2, symbol: "ARS" }),
  AUD: Object.freeze({ code: "AUD", decimals: 2, symbol: "A$" }),
  BGN: Object.freeze({ code: "BGN", decimals: 2, symbol: "BGN" }),
  BHD: Object.freeze({ code: "BHD", decimals: 3, symbol: "BHD" }),
  BRL: Object.freeze({ code: "BRL", decimals: 2, symbol: "R$" }),
  CAD: Object.freeze({ code: "CAD", decimals: 2, symbol: "CA$" }),
  CHF: Object.freeze({ code: "CHF", decimals: 2, symbol: "CHF" }),
  CLP: Object.freeze({ code: "CLP", decimals: 0, symbol: "CLP" }),
  CNY: Object.freeze({ code: "CNY", decimals: 2, symbol: "¥" }),
  COP: Object.freeze({ code: "COP", decimals: 2, symbol: "COP" }),
  CZK: Object.freeze({ code: "CZK", decimals: 2, symbol: "Kč" }),
  DKK: Object.freeze({ code: "DKK", decimals: 2, symbol: "kr" }),
  EGP: Object.freeze({ code: "EGP", decimals: 2, symbol: "E£" }),
  EUR: Object.freeze({ code: "EUR", decimals: 2, symbol: "€" }),
  GBP: Object.freeze({ code: "GBP", decimals: 2, symbol: "£" }),
  HKD: Object.freeze({ code: "HKD", decimals: 2, symbol: "HK$" }),
  HUF: Object.freeze({ code: "HUF", decimals: 2, symbol: "Ft" }),
  IDR: Object.freeze({ code: "IDR", decimals: 2, symbol: "Rp" }),
  ILS: Object.freeze({ code: "ILS", decimals: 2, symbol: "₪" }),
  INR: Object.freeze({ code: "INR", decimals: 2, symbol: "₹" }),
  ISK: Object.freeze({ code: "ISK", decimals: 0, symbol: "kr" }),
  JOD: Object.freeze({ code: "JOD", decimals: 3, symbol: "JOD" }),
  JPY: Object.freeze({ code: "JPY", decimals: 0, symbol: "¥" }),
  KES: Object.freeze({ code: "KES", decimals: 2, symbol: "KSh" }),
  KRW: Object.freeze({ code: "KRW", decimals: 0, symbol: "₩" }),
  KWD: Object.freeze({ code: "KWD", decimals: 3, symbol: "KWD" }),
  MAD: Object.freeze({ code: "MAD", decimals: 2, symbol: "MAD" }),
  MXN: Object.freeze({ code: "MXN", decimals: 2, symbol: "MX$" }),
  MYR: Object.freeze({ code: "MYR", decimals: 2, symbol: "RM" }),
  NGN: Object.freeze({ code: "NGN", decimals: 2, symbol: "₦" }),
  NOK: Object.freeze({ code: "NOK", decimals: 2, symbol: "kr" }),
  NZD: Object.freeze({ code: "NZD", decimals: 2, symbol: "NZ$" }),
  OMR: Object.freeze({ code: "OMR", decimals: 3, symbol: "OMR" }),
  PEN: Object.freeze({ code: "PEN", decimals: 2, symbol: "S/" }),
  PHP: Object.freeze({ code: "PHP", decimals: 2, symbol: "₱" }),
  PLN: Object.freeze({ code: "PLN", decimals: 2, symbol: "zł" }),
  RON: Object.freeze({ code: "RON", decimals: 2, symbol: "lei" }),
  SAR: Object.freeze({ code: "SAR", decimals: 2, symbol: "SAR" }),
  SEK: Object.freeze({ code: "SEK", decimals: 2, symbol: "kr" }),
  SGD: Object.freeze({ code: "SGD", decimals: 2, symbol: "S$" }),
  THB: Object.freeze({ code: "THB", decimals: 2, symbol: "฿" }),
  TND: Object.freeze({ code: "TND", decimals: 3, symbol: "TND" }),
  TRY: Object.freeze({ code: "TRY", decimals: 2, symbol: "₺" }),
  TWD: Object.freeze({ code: "TWD", decimals: 2, symbol: "NT$" }),
  UAH: Object.freeze({ code: "UAH", decimals: 2, symbol: "₴" }),
  USD: Object.freeze({ code: "USD", decimals: 2, symbol: "$" }),
  VND: Object.freeze({ code: "VND", decimals: 0, symbol: "₫" }),
  ZAR: Object.freeze({ code: "ZAR", decimals: 2, symbol: "R" }),
} as const satisfies Record<string, CurrencySpec>);

export type Currency = keyof typeof ISO_CURRENCIES;
export type CurrencyCode = Currency;

export const currencies: readonly Currency[] = Object.freeze(
  Object.keys(ISO_CURRENCIES) as Currency[],
);

export const currencySymbols: Readonly<Record<Currency, string>> = Object.freeze(
  Object.fromEntries(
    Object.entries(ISO_CURRENCIES).map(([code, spec]) => [code, spec.symbol]),
  ) as Record<Currency, string>,
);

export function isCurrency(value: unknown): value is Currency {
  return typeof value === "string" && Object.hasOwn(ISO_CURRENCIES, value);
}

export function currencyDecimals(currency: Currency): 0 | 2 | 3 {
  if (!isCurrency(currency)) {
    throw new TypeError(`Unsupported ISO 4217 currency: ${String(currency)}`);
  }
  return ISO_CURRENCIES[currency].decimals;
}
