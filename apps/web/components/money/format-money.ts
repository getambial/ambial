import { currencies, type Money, moneyDecimal } from "@ambial/core/money";
import { locale, t } from "@/i18n";

const formatters = new Map(
  currencies.map((currency) => [
    currency,
    new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      currencyDisplay: "narrowSymbol",
    }),
  ]),
);

export function formatMoney(value: Money): string {
  const formatter = formatters.get(value.currency);
  if (!formatter) throw new Error(`Unsupported currency: ${value.currency}`);
  // Passing the core decimal string preserves minor units beyond Number.MAX_SAFE_INTEGER.
  const amount = formatter
    .formatToParts(moneyDecimal(value) as Intl.StringNumericLiteral)
    .map((part) => (part.type === "minusSign" && part.value === "-" ? "−" : part.value))
    .join("");
  return t("app.currencyAmount", { amount, currency: value.currency });
}
