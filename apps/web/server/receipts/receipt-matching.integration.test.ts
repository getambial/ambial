import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../scripts/migrate.mjs";
import { companyStore } from "../company-store";
import { ecbRateStore } from "../reporting/fx/store";
import type { ReceiptExtractor } from "./extract";
import { receiptStore } from "./store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

function pdfFile(name: string, uniqueMarker: string) {
  const bytes = Buffer.from(`%PDF-1.4\n% ${uniqueMarker}\n%%EOF`);
  return new File([bytes], name, { type: "application/pdf" });
}

describe.skipIf(!databaseUrl)("Smart receipt matching persistence and concurrency", () => {
  const schema = `receipt_match_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const fakeExtractor: ReceiptExtractor = {
    id: "fake-local",
    async extract({ fileName }) {
      return {
        source: "filename",
        extractorId: "fake-local",
        supplier: fileName.replace(".pdf", ""),
        date: "2026-04-12",
        total: { currency: "GBP", minorUnits: "12000" },
      };
    },
  };
  const store = receiptStore(database, null, fakeExtractor);
  const user = randomUUID();
  const outsider = randomUUID();
  let companyId: string;
  let otherCompanyId: string;
  const tx1 = randomUUID();
  const tx2 = randomUUID();
  const tx3 = randomUUID();
  const otherTx = randomUUID();

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $2, $5, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [user, "Founder", "match-owner@example.test", outsider, "match-outsider@example.test"],
    );
    const companies = companyStore(database);
    companyId = (await companies.createCompany(user, "Matching Co Ltd")).id;
    otherCompanyId = (await companies.createCompany(user, "Other Co Ltd")).id;

    for (const [id, company, date] of [
      [tx1, companyId, "2026-04-12"],
      [tx2, companyId, "2026-04-13"],
      [tx3, companyId, "2026-04-14"],
      [otherTx, otherCompanyId, "2026-04-12"],
    ]) {
      await database.query(
        `INSERT INTO statement_transaction
         (id, company_id, provider, account, currency, source_id, completed_date, row_number, evidence, evidence_hash, source_file_hash, imported_by)
         VALUES ($1,$2,'revolut','Main','GBP',$1,$3,2,'{}','ev-hash','file-hash',$4)`,
        [id, company, date, user],
      );
    }
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("links a batch atomically with audit events, clears dismissals, and stays idempotent on retry", async () => {
    const r1 = await store.uploadReceipt(user, companyId, pdfFile("acme-one.pdf", "b1"));
    const r2 = await store.uploadReceipt(user, companyId, pdfFile("acme-two.pdf", "b2"));

    await store.dismissReceiptMatch(user, companyId, r1.id, tx1);
    expect(await store.listReceiptMatchDismissals(user, companyId)).toHaveLength(1);

    const pairs = [
      { receiptId: r1.id, expectedTransactionId: null, transactionId: tx1 },
      { receiptId: r2.id, expectedTransactionId: null, transactionId: tx2 },
    ];
    expect(await store.linkReceiptBatch(user, companyId, pairs)).toEqual({ linkedCount: 2 });
    // Retry is idempotent and writes zero additional audit events.
    expect(await store.linkReceiptBatch(user, companyId, pairs)).toEqual({ linkedCount: 0 });

    const events = await database.query(
      "SELECT receipt_id, transaction_id FROM receipt_link_event WHERE receipt_id = ANY($1::text[]) ORDER BY receipt_id",
      [[r1.id, r2.id]],
    );
    expect(events.rows).toHaveLength(2);
    expect(await store.listReceiptMatchDismissals(user, companyId)).toEqual([]);
  });

  it("rolls back the entire batch if any pair has a stale link, cross-company tx, or duplicate target", async () => {
    const rGood = await store.uploadReceipt(user, companyId, pdfFile("rollback-good.pdf", "rb1"));
    const rAlreadyLinked = await store.uploadReceipt(
      user,
      companyId,
      pdfFile("rollback-stale.pdf", "rb2"),
    );
    await store.setReceiptLink(user, companyId, rAlreadyLinked.id, null, tx3);

    // Malformed non-object entry rejected with validation error (never 500 TypeError).
    await expect(
      store.linkReceiptBatch(user, companyId, [
        null as unknown as {
          receiptId: string;
          expectedTransactionId: null;
          transactionId: string;
        },
      ]),
    ).rejects.toMatchObject({ code: "validation" });

    // Non-member rejected on batch link.
    await expect(
      store.linkReceiptBatch(outsider, companyId, [
        { receiptId: rGood.id, expectedTransactionId: null, transactionId: tx1 },
      ]),
    ).rejects.toMatchObject({ code: "not-found" });

    // Duplicate transactionId rejected before writes.
    await expect(
      store.linkReceiptBatch(user, companyId, [
        { receiptId: rGood.id, expectedTransactionId: null, transactionId: tx1 },
        { receiptId: rAlreadyLinked.id, expectedTransactionId: tx3, transactionId: tx1 },
      ]),
    ).rejects.toMatchObject({ code: "validation" });

    // Cross-company transaction rejected atomically.
    await expect(
      store.linkReceiptBatch(user, companyId, [
        { receiptId: rGood.id, expectedTransactionId: null, transactionId: tx1 },
        { receiptId: rAlreadyLinked.id, expectedTransactionId: tx3, transactionId: otherTx },
      ]),
    ).rejects.toMatchObject({ code: "validation" });

    // Stale expectedTransactionId on pair 2 rolls back pair 1 completely.
    await expect(
      store.linkReceiptBatch(user, companyId, [
        { receiptId: rGood.id, expectedTransactionId: null, transactionId: tx1 },
        { receiptId: rAlreadyLinked.id, expectedTransactionId: null, transactionId: tx2 },
      ]),
    ).rejects.toMatchObject({ code: "conflict" });

    const reloaded = (await store.listReceipts(user, companyId)).find((r) => r.id === rGood.id);
    expect(reloaded?.transactionId).toBeNull();
  });

  it("handles concurrent opposing-order batch links without deadlocks", async () => {
    const rA = await store.uploadReceipt(user, companyId, pdfFile("conc-a.pdf", "ca"));
    const rB = await store.uploadReceipt(user, companyId, pdfFile("conc-b.pdf", "cb"));

    const results = await Promise.allSettled([
      store.linkReceiptBatch(user, companyId, [
        { receiptId: rA.id, expectedTransactionId: null, transactionId: tx1 },
        { receiptId: rB.id, expectedTransactionId: null, transactionId: tx2 },
      ]),
      store.linkReceiptBatch(user, companyId, [
        { receiptId: rB.id, expectedTransactionId: null, transactionId: tx1 },
        { receiptId: rA.id, expectedTransactionId: null, transactionId: tx2 },
      ]),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ code: "conflict" });
  });

  it("persists dismissals with membership checks, updates manual metadata, and rescans via extractor", async () => {
    const r = await store.uploadReceipt(user, companyId, pdfFile("editable.pdf", "ed1"));
    expect(r.extracted?.extractorId).toBe("fake-local");

    // Non-member rejected across all matching & metadata operations.
    await expect(store.dismissReceiptMatch(outsider, companyId, r.id, tx1)).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(store.listReceiptMatchDismissals(outsider, companyId)).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(
      store.updateReceiptMetadata(outsider, companyId, r.id, { supplier: "Blocked" }),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(store.rescanReceiptMetadata(outsider, companyId, r.id)).rejects.toMatchObject({
      code: "not-found",
    });

    // Cross-company transaction rejected.
    await expect(store.dismissReceiptMatch(user, companyId, r.id, otherTx)).rejects.toMatchObject({
      code: "validation",
    });

    await store.dismissReceiptMatch(user, companyId, r.id, tx1);
    await store.dismissReceiptMatch(user, companyId, r.id, tx1); // idempotent
    expect(
      (await store.listReceiptMatchDismissals(user, companyId)).some(
        (d) => d.receiptId === r.id && d.transactionId === tx1,
      ),
    ).toBe(true);

    // Direct single-link via setReceiptLink also clears the matching dismissal.
    await store.setReceiptLink(user, companyId, r.id, null, tx1);
    expect(
      (await store.listReceiptMatchDismissals(user, companyId)).some(
        (d) => d.receiptId === r.id && d.transactionId === tx1,
      ),
    ).toBe(false);
    await store.setReceiptLink(user, companyId, r.id, tx1, null);
    await store.dismissReceiptMatch(user, companyId, r.id, tx1);

    // Updating metadata validates inputs, persists source: "manual", and clears stale dismissals.
    await expect(
      store.updateReceiptMetadata(user, companyId, r.id, {
        currency: "GBP",
        totalAmount: "10.00",
        vatAmount: "12.00",
      }),
    ).rejects.toMatchObject({ code: "validation" });

    const manual = await store.updateReceiptMetadata(user, companyId, r.id, {
      supplier: "Corrected Supplier Ltd",
      date: "2026-04-15",
      currency: "EUR",
      totalAmount: "89.90",
      vatAmount: "14.35",
      reference: "INV-8990",
      documentKind: "refund",
    });
    expect(manual.extracted).toEqual({
      source: "manual",
      documentKind: "refund",
      supplier: "Corrected Supplier Ltd",
      date: "2026-04-15",
      total: { currency: "EUR", minorUnits: "8990" },
      vat: { currency: "EUR", minorUnits: "1435" },
      reference: "INV-8990",
    });
    expect(
      (await store.listReceiptMatchDismissals(user, companyId)).some((d) => d.receiptId === r.id),
    ).toBe(false);

    // Rescanning re-runs the configured extractor against the stored bytes.
    const rescanned = await store.rescanReceiptMetadata(user, companyId, r.id);
    expect(rescanned.extracted).toEqual({
      source: "filename",
      extractorId: "fake-local",
      supplier: "editable",
      date: "2026-04-12",
      total: { currency: "GBP", minorUnits: "12000" },
    });
  });

  it("loads cached ECB FX observations without remote network calls", async () => {
    await database.query(
      `INSERT INTO fx_reference_rate (source, rate_date, base_currency, quote_currency, rate, source_url)
       VALUES
         ('ecb', '2026-05-04', 'EUR', 'GBP', 0.850000, 'https://ecb.example.test'),
         ('ecb', '2026-05-04', 'EUR', 'USD', 1.089744, 'https://ecb.example.test'),
         ('ecb', '2026-05-04', 'EUR', 'CHF', 0.9312, 'https://ecb.example.test')`,
    );
    const observations = await ecbRateStore(database).loadCachedFxObservations(
      "2026-05-01",
      "2026-05-10",
    );
    expect(observations).toEqual([
      {
        date: "2026-05-04",
        from: "EUR",
        to: "CHF",
        rate: "0.9312",
        source: "https://ecb.example.test",
      },
      {
        date: "2026-05-04",
        from: "EUR",
        to: "GBP",
        rate: "0.850000",
        source: "https://ecb.example.test",
      },
      {
        date: "2026-05-04",
        from: "EUR",
        to: "USD",
        rate: "1.089744",
        source: "https://ecb.example.test",
      },
    ]);
  });
});
