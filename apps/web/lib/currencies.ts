import type { Currency } from "@ambial/core/money";

export const appCurrencies = ["GBP", "EUR", "USD"] as const satisfies readonly Currency[];

export type AppCurrency = (typeof appCurrencies)[number];

export function isAppCurrency(value: unknown): value is AppCurrency {
  return typeof value === "string" && (appCurrencies as readonly string[]).includes(value);
}
