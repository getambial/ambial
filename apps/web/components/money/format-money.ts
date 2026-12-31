import { type Currency, currencyDecimals, type Money, moneyDecimal } from "@ambial/core/money";
import { locale, t } from "@/i18n";

const formatters = new Map<Currency, Intl.NumberFormat>();

function formatterFor(currency: Currency): Intl.NumberFormat {
  const existing = formatters.get(currency);
  if (existing) return existing;
  const decimals = currencyDecimals(currency);
  const created = new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
    currencyDisplay: "narrowSymbol",
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  formatters.set(currency, created);
  return created;
}

export function formatMoney(value: Money): string {
  const formatter = formatterFor(value.currency);
  // Passing the core decimal string preserves minor units beyond Number.MAX_SAFE_INTEGER.
  const amount = formatter
    .formatToParts(moneyDecimal(value) as Intl.StringNumericLiteral)
    .map((part) => (part.type === "minusSign" && part.value === "-" ? "−" : part.value))
    .join("");
  return t("app.currencyAmount", { amount, currency: value.currency });
}
