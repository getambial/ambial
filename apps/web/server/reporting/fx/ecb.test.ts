import { strToU8, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { ECB_HISTORY_URL, fetchEcbHistory, parseEcbHistory } from "./ecb";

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
