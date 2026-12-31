import "server-only";

import type { FxRateInput } from "@ambial/core/fx";
import { type Currency, isCurrency } from "@ambial/core/money";
import { parse } from "csv-parse/sync";
import { strFromU8, unzipSync } from "fflate";

export const ECB_SOURCE = "ecb";
export const ECB_HISTORY_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist.zip";
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024;
const MAX_CSV_BYTES = 8 * 1024 * 1024;
export const ECB_FETCH_TIMEOUT_MS = 15_000;

const positiveDecimal = /^(0|[1-9]\d*)(?:\.\d+)?$/;

export function isPositiveDecimal(value: string): boolean {
  return positiveDecimal.test(value) && /[1-9]/.test(value);
}

export function isRateDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * Parses raw `EUR -> <ISO>` daily observations from the official ECB historical archive.
 * Supports all ISO 4217 currencies recognised by `@ambial/core/money` while ignoring empty
 * trailing columns and obsolete non-kernel historical currencies (such as CYP, HRK, RUB).
 * Never pre-computes or rounds cross-rates; downstream valuation triangulates via `@ambial/core/fx`.
 */
export function parseEcbObservations(archive: Uint8Array): FxRateInput[] {
  if (archive.byteLength > MAX_ARCHIVE_BYTES) throw new Error("ECB archive exceeds size limit.");
  const files = unzipSync(archive, {
    filter: (entry) => entry.name === "eurofxref-hist.csv" && entry.originalSize <= MAX_CSV_BYTES,
  });
  const csv = files["eurofxref-hist.csv"];
  if (!csv || csv.byteLength > MAX_CSV_BYTES) throw new Error("ECB history CSV unavailable.");

  const currencyColumns: Currency[] = [];
  const rows: Record<string, string>[] = parse(strFromU8(csv), {
    bom: true,
    skip_empty_lines: true,
    trim: true,
    columns(values: string[]) {
      if (values.filter((value) => value === "Date").length !== 1) {
        throw new Error("ECB history columns invalid.");
      }
      const seen = new Set<string>();
      const mapped = values.map((value) => {
        if (value === "Date") return value;
        if (!value) return false;
        if (value === "EUR") {
          throw new Error("ECB history cannot quote EUR against EUR.");
        }
        if (seen.has(value)) {
          throw new Error(`ECB history contains duplicate column: ${value}`);
        }
        seen.add(value);
        if (isCurrency(value)) {
          currencyColumns.push(value);
          return value;
        }
        // Ignore obsolete historical currencies (e.g. CYP, EEK, HRK, LTL, LVL, RUB, TRL).
        return false;
      });
      if (!currencyColumns.length) {
        throw new Error("ECB history contains no supported currency columns.");
      }
      return mapped;
    },
  });

  if (!rows.length) throw new Error("ECB history empty.");

  const dates = new Set<string>();
  const observations: FxRateInput[] = [];
  for (const row of rows) {
    if (!row.Date || !isRateDate(row.Date) || dates.has(row.Date)) {
      throw new Error("ECB history date invalid.");
    }
    dates.add(row.Date);
    for (const quoteCurrency of currencyColumns) {
      const raw = row[quoteCurrency];
      if (!raw || raw === "N/A") continue;
      if (!isPositiveDecimal(raw)) {
        throw new Error(`ECB ${quoteCurrency} reference rate invalid.`);
      }
      observations.push({
        date: row.Date,
        from: "EUR",
        to: quoteCurrency,
        rate: raw,
        source: ECB_HISTORY_URL,
      });
    }
  }

  if (!observations.length) throw new Error("ECB reference rates unavailable.");
  return observations.sort((a, b) => a.date.localeCompare(b.date) || a.to.localeCompare(b.to));
}

async function downloadEcbArchive(fetcher: typeof fetch = fetch): Promise<Uint8Array> {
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
  return archive;
}

export async function fetchEcbObservations(fetcher: typeof fetch = fetch): Promise<FxRateInput[]> {
  return parseEcbObservations(await downloadEcbArchive(fetcher));
}
