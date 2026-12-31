import { randomUUID } from "node:crypto";
import type { FxRateInput } from "@ambial/core/fx";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../../../scripts/migrate.mjs";
import { ECB_HISTORY_URL } from "./ecb";
import { ecbRateStore } from "./store";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const obs = (date: string, to: FxRateInput["to"] = "GBP", value = "0.83670"): FxRateInput => ({
  date,
  from: "EUR",
  to,
  rate: value,
  source: ECB_HISTORY_URL,
});

describe.skipIf(!databaseUrl)("Durable normalized FX reference rate cache", () => {
  const schema = `ecb_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({
    connectionString: databaseUrl,
    options: `-c search_path=${schema}`,
    application_name: schema,
  });
  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
  });
  beforeEach(async () => {
    await database.query("DELETE FROM fx_reference_rate");
    await database.query("DELETE FROM fx_reference_rate_refresh");
  });
  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const expire = () =>
    database.query(
      "UPDATE fx_reference_rate_refresh SET last_attempt_at = CURRENT_TIMESTAMP - interval '7 hours'",
    );

  it("stores multi-currency EUR observations once, serves inclusive dates and reuses cache across instances", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue([
        obs("2026-12-03", "GBP", "0.83123"),
        obs("2026-12-04", "GBP", "0.83413"),
        obs("2026-12-04", "JPY", "161.20"),
        obs("2026-12-04", "CHF", "0.9312"),
        obs("2026-12-07", "GBP", "0.83670"),
      ]);
    const store = ecbRateStore(database, fetcher);
    expect(await store.loadEcbRates("2026-12-04", "2026-12-06")).toEqual([
      obs("2026-12-04", "CHF", "0.9312"),
      obs("2026-12-04", "GBP", "0.83413"),
      obs("2026-12-04", "JPY", "161.20"),
    ]);
    const nextFetcher = vi.fn().mockRejectedValue(new Error("Offline"));
    const restarted = ecbRateStore(database, nextFetcher);
    expect(await restarted.loadEcbRates("2026-12-03", "2026-12-07")).toEqual([
      obs("2026-12-03", "GBP", "0.83123"),
      obs("2026-12-04", "CHF", "0.9312"),
      obs("2026-12-04", "GBP", "0.83413"),
      obs("2026-12-04", "JPY", "161.20"),
      obs("2026-12-07", "GBP", "0.83670"),
    ]);
    expect(await restarted.loadCachedFxObservations("2026-12-04", "2026-12-04")).toEqual([
      obs("2026-12-04", "CHF", "0.9312"),
      obs("2026-12-04", "GBP", "0.83413"),
      obs("2026-12-04", "JPY", "161.20"),
    ]);
    expect(await restarted.loadEcbRates("2026-12-05", "2026-12-06")).toEqual([]);
    await expire();
    await restarted.loadEcbRates("2026-12-03", "2026-12-07");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(nextFetcher).not.toHaveBeenCalled();
  });

  it("refreshes at a bounded interval for unpublished days, preserves existing evidence immutably and appends dates", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce([obs("2026-12-04", "GBP", "0.83413")])
      .mockResolvedValueOnce([
        obs("2026-12-04", "GBP", "0.99999"),
        obs("2026-12-07", "GBP", "0.83670"),
      ]);
    const store = ecbRateStore(database, fetcher);
    expect(await store.loadEcbRates("2026-12-04", "2026-12-07")).toEqual([
      obs("2026-12-04", "GBP", "0.83413"),
    ]);
    await store.loadEcbRates("2026-12-04", "2026-12-07");
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expire();
    expect(await store.loadEcbRates("2026-12-04", "2026-12-07")).toEqual([
      obs("2026-12-04", "GBP", "0.83413"),
      obs("2026-12-07", "GBP", "0.83670"),
    ]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(
      (await database.query("SELECT last_success_at FROM fx_reference_rate_refresh")).rows[0]
        ?.last_success_at,
    ).toBeInstanceOf(Date);
  });

  it("returns stale cached dates during outages and throttles failed refreshes, including a cold cache", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce([obs("2026-12-04", "GBP", "0.83413")])
      .mockRejectedValue(new Error("Offline"));
    const store = ecbRateStore(database, fetcher);
    await store.loadEcbRates("2026-12-04", "2026-12-07");
    await expire();
    expect(await store.loadEcbRates("2026-12-04", "2026-12-07")).toEqual([
      obs("2026-12-04", "GBP", "0.83413"),
    ]);
    await store.loadEcbRates("2026-12-04", "2026-12-07");
    expect(fetcher).toHaveBeenCalledTimes(2);
    await database.query("DELETE FROM fx_reference_rate_refresh");
    const missing = ecbRateStore(database, fetcher);
    expect(await missing.loadEcbRates("2025-01-01", "2025-01-02")).toEqual([]);
    await missing.loadEcbRates("2025-01-01", "2025-01-02");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("allows one concurrent refresh and releases the session lock afterwards", async () => {
    let fetched: (() => void) | undefined;
    let finish: ((rates: FxRateInput[]) => void) | undefined;
    const started = new Promise<void>((resolve) => {
      fetched = resolve;
    });
    const source = new Promise<FxRateInput[]>((resolve) => {
      finish = resolve;
    });
    const fetcher = vi.fn(() => {
      fetched?.();
      return source;
    });
    const store = ecbRateStore(database, fetcher);
    const first = store.loadEcbRates("2026-12-07", "2026-12-07");
    await started;
    const second = store.loadEcbRates("2026-12-07", "2026-12-07");
    await vi.waitFor(async () => {
      const waiting = await admin.query<{ count: number }>(
        "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE application_name = $1 AND wait_event = 'advisory'",
        [schema],
      );
      expect(waiting.rows[0]?.count).toBe(1);
    });
    finish?.([obs("2026-12-07", "GBP", "0.83670")]);
    expect(await first).toEqual([obs("2026-12-07", "GBP", "0.83670")]);
    expect(await second).toEqual([obs("2026-12-07", "GBP", "0.83670")]);
    expect(await store.loadEcbRates("2026-12-07", "2026-12-07")).toEqual([
      obs("2026-12-07", "GBP", "0.83670"),
    ]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("handles multi-batch UNNEST inserts (>10,000 rows) and intra-batch duplicate keys without overwriting", async () => {
    const batch: FxRateInput[] = [];
    const start = Date.UTC(2020, 0, 1);
    const quotes: FxRateInput["to"][] = ["GBP", "USD", "CHF", "JPY", "SEK", "NOK", "CAD", "AUD"];
    for (let dayOffset = 0; dayOffset < 1260; dayOffset += 1) {
      const date = new Date(start + dayOffset * 86_400_000).toISOString().slice(0, 10);
      for (const quote of quotes) {
        batch.push(obs(date, quote, "1.2345"));
      }
    }
    // Inject both an intra-batch duplicate (within the first 10,000-row batch) AND a cross-batch
    // duplicate (in the second batch); ON CONFLICT DO NOTHING must keep the first value in both cases.
    batch.splice(100, 0, obs("2020-01-01", "USD", "8.8888"));
    batch.push(obs("2020-01-01", "GBP", "9.9999"));
    expect(batch.length).toBeGreaterThan(10_000);

    const store = ecbRateStore(database, async () => batch);
    const firstDay = await store.loadEcbRates("2020-01-01", "2020-01-01");
    expect(firstDay).toHaveLength(quotes.length);
    expect(firstDay.find((r) => r.to === "USD")?.rate).toBe("1.2345");
    expect(firstDay.find((r) => r.to === "GBP")?.rate).toBe("1.2345");
    const totalCount = await database.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM fx_reference_rate",
    );
    expect(totalCount.rows[0]?.count).toBe(String(1260 * quotes.length));
  });
});
