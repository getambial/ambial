import "server-only";

import type { ReportingRate } from "@ambial/core/reporting";
import { parse } from "csv-parse/sync";
import { strFromU8, unzipSync } from "fflate";

export const ECB_HISTORY_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist.zip";
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024;
const MAX_CSV_BYTES = 8 * 1024 * 1024;
export const ECB_FETCH_TIMEOUT_MS = 15_000;

const positiveDecimal = /^(0|[1-9]\d*)(?:\.\d+)?$/;

function parseDecimalRatio(value: string): { digits: bigint; scale: number } {
  const dot = value.indexOf(".");
  const digits = BigInt(dot === -1 ? value : value.slice(0, dot) + value.slice(dot + 1));
  const scale = dot === -1 ? 0 : value.length - dot - 1;
  return { digits, scale };
}

// Exact bigint division of two positive decimals (gbpPerEur / usdPerEur) rounded half-away-from-zero to `decimals` places.
function divideDecimals(numeratorStr: string, denominatorStr: string, decimals = 6): string {
  const num = parseDecimalRatio(numeratorStr);
  const den = parseDecimalRatio(denominatorStr);
  const shift = decimals + den.scale - num.scale;
  const scaledNum = shift >= 0 ? num.digits * 10n ** BigInt(shift) : num.digits;
  const scaledDen = shift < 0 ? den.digits * 10n ** BigInt(-shift) : den.digits;
  const quotient = scaledNum / scaledDen;
  const remainder = scaledNum % scaledDen;
  const rounded = quotient + (remainder * 2n >= scaledDen ? 1n : 0n);
  const raw = rounded.toString().padStart(decimals + 1, "0");
  const whole = raw.slice(0, raw.length - decimals);
  const frac = raw.slice(raw.length - decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

export function isRateDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function parseEcbHistory(archive: Uint8Array): ReportingRate[] {
  if (archive.byteLength > MAX_ARCHIVE_BYTES) throw new Error("ECB archive exceeds size limit.");
  const files = unzipSync(archive, {
    filter: (entry) => entry.name === "eurofxref-hist.csv" && entry.originalSize <= MAX_CSV_BYTES,
  });
  const csv = files["eurofxref-hist.csv"];
  if (!csv || csv.byteLength > MAX_CSV_BYTES) throw new Error("ECB history CSV unavailable.");
  let headers: string[] = [];
  const rows: Record<string, string>[] = parse(strFromU8(csv), {
    bom: true,
    skip_empty_lines: true,
    trim: true,
    columns(values: string[]) {
      headers = values;
      if (
        values.filter((value) => value === "Date").length !== 1 ||
        values.filter((value) => value === "GBP").length !== 1
      )
        throw new Error("ECB history columns invalid.");
      const hasUsd = values.filter((value) => value === "USD").length === 1;
      return values.map((value) =>
        value === "Date" || value === "GBP" || (hasUsd && value === "USD") ? value : false,
      );
    },
  });
  if (!headers.length || !rows.length) throw new Error("ECB history empty.");
  const dates = new Set<string>();
  const rates: ReportingRate[] = [];
  for (const row of rows) {
    if (!row.Date || !isRateDate(row.Date) || dates.has(row.Date))
      throw new Error("ECB history date invalid.");
    dates.add(row.Date);
    if (row.GBP === "N/A") continue;
    if (!row.GBP || !positiveDecimal.test(row.GBP) || !/[1-9]/.test(row.GBP))
      throw new Error("ECB GBP reference rate invalid.");
    rates.push({
      date: row.Date,
      currency: "EUR",
      baseCurrency: "GBP",
      baseUnitsPerUnit: row.GBP,
      sourceUrl: ECB_HISTORY_URL,
    });
    if (row.USD && row.USD !== "N/A" && positiveDecimal.test(row.USD) && /[1-9]/.test(row.USD)) {
      rates.push({
        date: row.Date,
        currency: "USD",
        baseCurrency: "GBP",
        baseUnitsPerUnit: divideDecimals(row.GBP, row.USD, 6),
        sourceUrl: ECB_HISTORY_URL,
      });
    }
  }
  if (!rates.length) throw new Error("ECB GBP reference rates unavailable.");
  return rates.sort((a, b) => a.date.localeCompare(b.date) || a.currency.localeCompare(b.currency));
}

export async function fetchEcbHistory(fetcher: typeof fetch = fetch): Promise<ReportingRate[]> {
  const response = await fetcher(ECB_HISTORY_URL, {
    signal: AbortSignal.timeout(ECB_FETCH_TIMEOUT_MS),
    cache: "no-store",
  });
  if (!response.ok || !response.body) throw new Error("ECB reference rates unavailable.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ARCHIVE_BYTES) throw new Error("ECB archive exceeds size limit.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  const archive = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    archive.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return parseEcbHistory(archive);
}
