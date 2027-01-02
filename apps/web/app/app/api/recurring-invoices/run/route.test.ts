import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const runAllDueMock = vi.fn();
vi.mock("@/server/recurring-invoices", () => ({
  runAllDueRecurringSchedulesForCron: () => runAllDueMock(),
}));

import { POST } from "./route";

const originalSecret = process.env.AMBIAL_CRON_SECRET;

afterEach(() => {
  runAllDueMock.mockReset();
  if (originalSecret === undefined) delete process.env.AMBIAL_CRON_SECRET;
  else process.env.AMBIAL_CRON_SECRET = originalSecret;
});

describe("POST /app/api/recurring-invoices/run", () => {
  it("fails closed with 503 when AMBIAL_CRON_SECRET is unset or too short", async () => {
    delete process.env.AMBIAL_CRON_SECRET;
    const res1 = await POST(
      new Request("https://books.example.test/app/api/recurring-invoices/run", {
        method: "POST",
      }),
    );
    expect(res1.status).toBe(503);
    expect(runAllDueMock).not.toHaveBeenCalled();

    process.env.AMBIAL_CRON_SECRET = "too-short";
    const res2 = await POST(
      new Request("https://books.example.test/app/api/recurring-invoices/run", {
        method: "POST",
        headers: { Authorization: "Bearer too-short" },
      }),
    );
    expect(res2.status).toBe(503);
    expect(runAllDueMock).not.toHaveBeenCalled();
  });

  it("rejects missing or mismatched bearer tokens with 401", async () => {
    process.env.AMBIAL_CRON_SECRET = "a".repeat(48);
    const missing = await POST(
      new Request("https://books.example.test/app/api/recurring-invoices/run", {
        method: "POST",
      }),
    );
    expect(missing.status).toBe(401);

    const wrong = await POST(
      new Request("https://books.example.test/app/api/recurring-invoices/run", {
        method: "POST",
        headers: { Authorization: `Bearer ${"b".repeat(48)}` },
      }),
    );
    expect(wrong.status).toBe(401);
    expect(runAllDueMock).not.toHaveBeenCalled();
  });

  it("runs due schedules and returns aggregate counts only on valid bearer secret", async () => {
    process.env.AMBIAL_CRON_SECRET = "c".repeat(48);
    runAllDueMock.mockResolvedValue({
      processed: 2,
      createdDrafts: 1,
      issued: 0,
      emailed: 1,
      failed: 0,
      results: [{ scheduleId: "s1", scheduleName: "Private Client", status: "emailed" }],
    });

    const res = await POST(
      new Request("https://books.example.test/app/api/recurring-invoices/run", {
        method: "POST",
        headers: { Authorization: `Bearer ${"c".repeat(48)}` },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const json = await res.json();
    expect(json).toEqual({
      processed: 2,
      createdDrafts: 1,
      issued: 0,
      emailed: 1,
      failed: 0,
    });
    expect(json.results).toBeUndefined();
  });
});
