import { type DateRange, isValidDateRange } from "@/lib/date-range";

type SearchParams = Pick<URLSearchParams, "get" | "getAll">;

export function transactionPeriod(params: SearchParams): DateRange | null | undefined {
  const from = params.get("from");
  const to = params.get("to");
  if (from === null && to === null && params.get("reviewScope") !== "report") return undefined;
  if (
    from === null ||
    to === null ||
    params.getAll("from").length !== 1 ||
    params.getAll("to").length !== 1 ||
    !isValidDateRange({ from, to }, "9999-12-31")
  )
    return null;
  return { from, to };
}

export function matchesTransactionPeriod(date: string, period: DateRange | null | undefined) {
  return period === undefined || (period !== null && date >= period.from && date <= period.to);
}

export function reportReturnHref(
  companyId: string,
  value: string | null,
  period: DateRange | null | undefined,
): string | undefined {
  if (!value || !period || !value.startsWith("/") || value.startsWith("//")) return undefined;
  if (value.includes("\\") || /\s/.test(value)) return undefined;
  const base = `/app/companies/${companyId}/reports`;
  const url = new URL(value, "https://ambial.invalid");
  if (url.pathname !== base && url.pathname !== `${base}/profit-and-loss`) return undefined;
  const query = new URLSearchParams({ from: period.from, to: period.to });
  for (const key of ["currency", "wallet", "category"]) {
    const filter = url.searchParams.get(key);
    if (filter !== null) query.set(key, filter);
  }
  return `${url.pathname}?${query}${url.hash === "#expenses" ? url.hash : ""}`;
}
