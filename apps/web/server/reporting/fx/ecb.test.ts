import { strToU8, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import {
  divideDecimals,
  ECB_HISTORY_URL,
  ecbRatesForTargetCurrency,
  fetchEcbHistory,
  parseEcbDailyRows,
  parseEcbHistory,
} from "./ecb";

vi.mock("server-only", () => ({}));

function archive(csv: string) {
  return zipSync({ "eurofxref-hist.csv": strToU8(csv) });
}

describe("ECB daily reference rate source", () => {
  it("reads GBP quoted against one EUR and derives exact USD to GBP cross-rates", () => {
    expect(
      parseEcbHistory(
        archive(
          "Date,USD,GBP,\n2026-12-07,1.0865,0.83670,\n2026-12-04,1.0801,0.83413,\n2026-12-03,1.08,N/A,\n",
        ),
      ),
    ).toEqual([
      {
        date: "2026-12-04",
        currency: "EUR",
        baseCurrency: "GBP",
        baseUnitsPerUnit: "0.83413",
        sourceUrl: ECB_HISTORY_URL,
      },
      {
        date: "2026-12-04",
        currency: "USD",
        baseCurrency: "GBP",
        baseUnitsPerUnit: "0.772271",
        sourceUrl: ECB_HISTORY_URL,
      },
      {
        date: "2026-12-07",
        currency: "EUR",
        baseCurrency: "GBP",
        baseUnitsPerUnit: "0.83670",
        sourceUrl: ECB_HISTORY_URL,
      },
      {
        date: "2026-12-07",
        currency: "USD",
        baseCurrency: "GBP",
        baseUnitsPerUnit: "0.770087",
        sourceUrl: ECB_HISTORY_URL,
      },
    ]);
  });

  it.each([
    "Date,USD\n2026-12-07,1.08",
    "Date,GBP,GBP\n2026-12-07,0.83,0.83",
    "Date,GBP\n2026-02-30,0.83",
    "Date,GBP\n2026-12-07,0.83\n2026-12-07,0.84",
    "Date,GBP\n2026-12-07,0",
    "Date,GBP\n2026-12-07,-0.83",
    "Date,GBP\n2026-12-07,8.3e-1",
    "Date,GBP\n2026-12-07,N/A",
    "Date,GBP\n",
  ])("rejects malformed or unavailable rate evidence: %s", (csv) => {
    expect(() => parseEcbHistory(archive(csv))).toThrow();
  });

  it("requests only the public global file, with a timeout and no report or company parameters", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(new Uint8Array(archive("Date,GBP\n2026-12-07,0.8367\n"))));
    expect(await fetchEcbHistory(fetcher)).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledWith(ECB_HISTORY_URL, {
      signal: expect.any(AbortSignal),
      cache: "no-store",
    });
  });

  it("derives exact EUR-base and USD-base reporting rates from raw ECB daily rows", () => {
    const daily = parseEcbDailyRows(archive("Date,USD,GBP,\n2026-12-07,1.25,0.80,\n"));
    expect(ecbRatesForTargetCurrency(daily, "EUR")).toEqual([
      {
        date: "2026-12-07",
        currency: "GBP",
        baseCurrency: "EUR",
        baseUnitsPerUnit: "1.25",
        sourceUrl: ECB_HISTORY_URL,
      },
      {
        date: "2026-12-07",
        currency: "USD",
        baseCurrency: "EUR",
        baseUnitsPerUnit: "0.8",
        sourceUrl: ECB_HISTORY_URL,
      },
    ]);
    expect(ecbRatesForTargetCurrency(daily, "USD")).toEqual([
      {
        date: "2026-12-07",
        currency: "EUR",
        baseCurrency: "USD",
        baseUnitsPerUnit: "1.25",
        sourceUrl: ECB_HISTORY_URL,
      },
      {
        date: "2026-12-07",
        currency: "GBP",
        baseCurrency: "USD",
        baseUnitsPerUnit: "1.5625",
        sourceUrl: ECB_HISTORY_URL,
      },
    ]);
  });

  it("validates divideDecimals inputs, rounds half-away-from-zero and avoids double-rounding legacy USD cross-rates", () => {
    expect(divideDecimals("1", "2", 0)).toBe("1");
    expect(divideDecimals("1", "3", 6)).toBe("0.333333");
    expect(divideDecimals("2", "3", 6)).toBe("0.666667");
    expect(() => divideDecimals("1", "0", 6)).toThrow(RangeError);
    expect(() => divideDecimals("0", "1", 6)).toThrow(RangeError);
    expect(() => divideDecimals("-1.5", "1", 6)).toThrow(RangeError);
    expect(() => divideDecimals("1", "1", -1)).toThrow(RangeError);
    expect(() => divideDecimals("0.0000001", "1", 6)).toThrow(RangeError);

    // Legacy row with usdPerEur: null must compute GBP -> USD as single-step 1 / 0.63 = 1.587302 (not 1.587301)
    const legacyUsd = ecbRatesForTargetCurrency(
      [
        {
          date: "2026-12-07",
          gbpPerEur: "0.71",
          usdPerEur: null,
          gbpPerUsd: "0.63",
          sourceUrl: ECB_HISTORY_URL,
        },
      ],
      "USD",
    );
    expect(legacyUsd.find((r) => r.currency === "GBP")?.baseUnitsPerUnit).toBe("1.587302");

    expect(() => ecbRatesForTargetCurrency([], "CHF" as unknown as "GBP")).toThrow(TypeError);
  });

  it("rejects failed responses, oversized archives and missing CSV files", async () => {
    const failed = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Unavailable", { status: 503 }));
    await expect(fetchEcbHistory(failed)).rejects.toThrow();
    const oversized = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(new Uint8Array(2 * 1024 * 1024 + 1)));
    await expect(fetchEcbHistory(oversized)).rejects.toThrow("size limit");
    expect(() => parseEcbHistory(zipSync({ "other.csv": strToU8("Date,GBP") }))).toThrow();
  });
});
