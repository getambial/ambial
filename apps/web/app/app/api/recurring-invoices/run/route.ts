import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

import { runAllDueRecurringSchedulesForCron } from "@/server/recurring-invoices";

export const dynamic = "force-dynamic";

const MIN_CRON_SECRET_LENGTH = 32;

function secretsMatch(provided: string, expected: string): boolean {
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

export async function POST(request: Request) {
  const secret = process.env.AMBIAL_CRON_SECRET?.trim();
  if (!secret || secret.length < MIN_CRON_SECRET_LENGTH) {
    return NextResponse.json(
      { error: "Recurring invoice cron endpoint is not configured." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  const provided = match?.[1];
  if (!provided || !secretsMatch(provided, secret)) {
    return NextResponse.json(
      { error: "Unauthorised." },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  }

  const summary = await runAllDueRecurringSchedulesForCron();
  return NextResponse.json(
    {
      processed: summary.processed,
      createdDrafts: summary.createdDrafts,
      issued: summary.issued,
      emailed: summary.emailed,
      failed: summary.failed,
    },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
}
