import { strToU8, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { ECB_HISTORY_URL, fetchEcbObservations, parseEcbObservations } from "./ecb";

vi.mock("server-only", () => ({}));

function archive(csv: string) {
  return zipSync({ "eurofxref-hist.csv": strToU8(csv) });
}

describe("ECB daily reference rate source", () => {
  it("parses raw EUR -> ISO observations across all supported currencies while skipping N/A and obsolete columns", () => {
    const csv = [
      "Date,USD,JPY,CYP,GBP,CHF,HRK,RUB,IDR,ISK,SEK,",
      "2026-12-07,1.0865,162.45,N/A,0.83670,0.9312,N/A,N/A,17123.5,149.1,11.425,",
      "2026-12-04,1.0801,161.20,0.58527,0.83413,N/A,7.5345,89.1,17010.0,N/A,11.40,",
      "2026-12-03,N/A,N/A,0.58527,N/A,N/A,N/A,N/A,N/A,N/A,N/A,",
    ].join("\n");

    const observations = parseEcbObservations(archive(csv));
    expect(observations).toEqual([
      { date: "2026-12-04", from: "EUR", to: "GBP", rate: "0.83413", source: ECB_HISTORY_URL },
      { date: "2026-12-04", from: "EUR", to: "IDR", rate: "17010.0", source: ECB_HISTORY_URL },
      { date: "2026-12-04", from: "EUR", to: "JPY", rate: "161.20", source: ECB_HISTORY_URL },
      { date: "2026-12-04", from: "EUR", to: "SEK", rate: "11.40", source: ECB_HISTORY_URL },
      { date: "2026-12-04", from: "EUR", to: "USD", rate: "1.0801", source: ECB_HISTORY_URL },
      { date: "2026-12-07", from: "EUR", to: "CHF", rate: "0.9312", source: ECB_HISTORY_URL },
      { date: "2026-12-07", from: "EUR", to: "GBP", rate: "0.83670", source: ECB_HISTORY_URL },
      { date: "2026-12-07", from: "EUR", to: "IDR", rate: "17123.5", source: ECB_HISTORY_URL },
      { date: "2026-12-07", from: "EUR", to: "ISK", rate: "149.1", source: ECB_HISTORY_URL },
      { date: "2026-12-07", from: "EUR", to: "JPY", rate: "162.45", source: ECB_HISTORY_URL },
      { date: "2026-12-07", from: "EUR", to: "SEK", rate: "11.425", source: ECB_HISTORY_URL },
      { date: "2026-12-07", from: "EUR", to: "USD", rate: "1.0865", source: ECB_HISTORY_URL },
    ]);
    // Never synthesizes pre-rounded cross-rates (such as USD -> GBP)
    expect(observations.every((obs) => obs.from === "EUR")).toBe(true);
  });

  it.each([
    "USD,GBP\n1.08,0.83",
    "Date,CYP,HRK\n2026-12-07,0.58,7.53",
    "Date,EUR,GBP\n2026-12-07,1,0.83",
    "Date,GBP,GBP\n2026-12-07,0.83,0.83",
    "Date,GBP\n2026-02-30,0.83",
    "Date,GBP\n2026-12-07,0.83\n2026-12-07,0.84",
    "Date,GBP\n2026-12-07,0",
    "Date,GBP\n2026-12-07,-0.83",
    "Date,GBP\n2026-12-07,8.3e-1",
    "Date,GBP\n2026-12-07,N/A",
    "Date,GBP\n",
  ])("rejects malformed or unavailable rate evidence: %s", (csv) => {
    expect(() => parseEcbObservations(archive(csv))).toThrow();
  });

  it("requests only the public global file, with a timeout and no report or company parameters", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(new Uint8Array(archive("Date,GBP,JPY\n2026-12-07,0.8367,162.45\n"))),
      );
    expect(await fetchEcbObservations(fetcher)).toHaveLength(2);
    expect(fetcher).toHaveBeenCalledWith(ECB_HISTORY_URL, {
      signal: expect.any(AbortSignal),
      cache: "no-store",
    });
  });

  it("rejects failed responses, oversized archives and missing CSV files", async () => {
    const failed = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Unavailable", { status: 503 }));
    await expect(fetchEcbObservations(failed)).rejects.toThrow();
    const oversized = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(new Uint8Array(2 * 1024 * 1024 + 1)));
    await expect(fetchEcbObservations(oversized)).rejects.toThrow("size limit");
    expect(() => parseEcbObservations(zipSync({ "other.csv": strToU8("Date,GBP") }))).toThrow();
  });
});
