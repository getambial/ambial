import { randomUUID } from "node:crypto";
import type { ReportingRate } from "@ambial/core/reporting";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../../../scripts/migrate.mjs";
import { ECB_HISTORY_URL } from "./ecb";
import { ecbRateStore } from "./store";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const rate = (date: string, value = "0.83670"): ReportingRate => ({
  date,
  currency: "EUR",
  baseCurrency: "GBP",
  baseUnitsPerUnit: value,
  sourceUrl: ECB_HISTORY_URL,
});

describe.skipIf(!databaseUrl)("Durable ECB reference rate cache", () => {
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
    await database.query("DELETE FROM ecb_reference_rate");
    await database.query("DELETE FROM ecb_reference_rate_refresh");
  });
  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const expire = () =>
    database.query(
      "UPDATE ecb_reference_rate_refresh SET last_attempt_at = CURRENT_TIMESTAMP - interval '7 hours'",
    );

  it("stores the complete public feed once, serves exact inclusive dates and reuses it across instances", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue([
        rate("2026-12-03", "0.83123"),
        rate("2026-12-04", "0.83413"),
        rate("2026-12-07"),
      ]);
    const store = ecbRateStore(database, fetcher);
    expect(await store.loadEcbRates("2026-12-04", "2026-12-06")).toEqual([
      rate("2026-12-04", "0.83413"),
    ]);
    const nextFetcher = vi.fn().mockRejectedValue(new Error("Offline"));
    const restarted = ecbRateStore(database, nextFetcher);
    expect(await restarted.loadEcbRates("2026-12-03", "2026-12-07")).toEqual([
      rate("2026-12-03", "0.83123"),
      rate("2026-12-04", "0.83413"),
      rate("2026-12-07"),
    ]);
    expect(await restarted.loadEcbRates("2026-12-05", "2026-12-06")).toEqual([]);
    await expire();
    await restarted.loadEcbRates("2026-12-03", "2026-12-07");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(nextFetcher).not.toHaveBeenCalled();
  });

  it("refreshes at a bounded interval for unpublished days, preserves existing evidence and appends dates", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce([rate("2026-12-04", "0.83413")])
      .mockResolvedValueOnce([rate("2026-12-04", "0.99999"), rate("2026-12-07")]);
    const store = ecbRateStore(database, fetcher);
    expect(await store.loadEcbRates("2026-12-04", "2026-12-07")).toEqual([
      rate("2026-12-04", "0.83413"),
    ]);
    await store.loadEcbRates("2026-12-04", "2026-12-07");
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expire();
    expect(await store.loadEcbRates("2026-12-04", "2026-12-07")).toEqual([
      rate("2026-12-04", "0.83413"),
      rate("2026-12-07"),
    ]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(
      (await database.query("SELECT last_success_at FROM ecb_reference_rate_refresh")).rows[0]
        ?.last_success_at,
    ).toBeInstanceOf(Date);
  });

  it("returns stale cached dates during outages and throttles failed refreshes, including a cold cache", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce([rate("2026-12-04", "0.83413")])
      .mockRejectedValue(new Error("Offline"));
    const store = ecbRateStore(database, fetcher);
    await store.loadEcbRates("2026-12-04", "2026-12-07");
    await expire();
    expect(await store.loadEcbRates("2026-12-04", "2026-12-07")).toEqual([
      rate("2026-12-04", "0.83413"),
    ]);
    await store.loadEcbRates("2026-12-04", "2026-12-07");
    expect(fetcher).toHaveBeenCalledTimes(2);
    await database.query("DELETE FROM ecb_reference_rate_refresh");
    const missing = ecbRateStore(database, fetcher);
    expect(await missing.loadEcbRates("2025-01-01", "2025-01-02")).toEqual([]);
    await missing.loadEcbRates("2025-01-01", "2025-01-02");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("allows one concurrent refresh and releases the session lock afterwards", async () => {
    let fetched: (() => void) | undefined;
    let finish: ((rates: ReportingRate[]) => void) | undefined;
    const started = new Promise<void>((resolve) => {
      fetched = resolve;
    });
    const source = new Promise<ReportingRate[]>((resolve) => {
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
    finish?.([rate("2026-12-07")]);
    expect(await first).toEqual([rate("2026-12-07")]);
    expect(await second).toEqual([rate("2026-12-07")]);
    expect(await store.loadEcbRates("2026-12-07", "2026-12-07")).toEqual([rate("2026-12-07")]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
