import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RECEIPT_MAX_BYTES } from "../../lib/receipts";
import { migrate } from "../../scripts/migrate.mjs";
import { companyStore } from "../company-store";
import { receiptStore } from "./store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const pdf = Buffer.from("%PDF-1.4\nSynthetic receipt\n%%EOF");
function file(name = "receipt.pdf", bytes: Uint8Array = pdf, type = "application/pdf") {
  return new File([new Uint8Array(bytes)], name, { type });
}

describe.skipIf(!databaseUrl)("Company receipts", () => {
  const schema = `receipt_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const store = receiptStore(database);
  const user = randomUUID();
  const outsider = randomUUID();
  let companyId: string;
  let otherCompanyId: string;
  const transaction = randomUUID();
  const alternative = randomUUID();
  const otherTransaction = randomUUID();

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $2, $5, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [
        user,
        "Synthetic founder",
        "receipt-owner@example.test",
        outsider,
        "receipt-outsider@example.test",
      ],
    );
    const companies = companyStore(database);
    companyId = (await companies.createCompany(user, "Receipt company")).id;
    otherCompanyId = (await companies.createCompany(user, "Other receipt company")).id;
    for (const [id, company] of [
      [transaction, companyId],
      [alternative, companyId],
      [otherTransaction, otherCompanyId],
    ])
      await database.query(
        "INSERT INTO statement_transaction (id, company_id, provider, account, currency, source_id, completed_date, row_number, evidence, evidence_hash, source_file_hash, imported_by) VALUES ($1,$2,'revolut','Main','GBP',$1,'2026-12-03',2,'{}','synthetic-evidence','synthetic-file',$3)",
        [id, company, user],
      );
  });
  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("preserves original bytes and deduplicates concurrent uploads within each company", async () => {
    const [first, retry] = await Promise.all([
      store.uploadReceipt(user, companyId, file()),
      store.uploadReceipt(user, companyId, file("renamed.pdf")),
    ]);
    expect(first).toEqual(retry);
    expect(await store.listReceipts(user, companyId)).toEqual([first]);
    expect(await store.readReceiptFile(user, companyId, first.id)).toEqual({
      receipt: first,
      bytes: pdf,
    });
    const other = await store.uploadReceipt(user, otherCompanyId, file());
    expect(other.id).not.toBe(first.id);
  });

  it("requires membership for every operation and rejects cross-company receipt access", async () => {
    const receipt = await store.uploadReceipt(user, companyId, file());
    await expect(store.listReceipts(outsider, companyId)).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(store.uploadReceipt(outsider, companyId, file())).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(store.readReceiptFile(outsider, companyId, receipt.id)).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(
      store.setReceiptLink(outsider, companyId, receipt.id, null, transaction),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(store.readReceiptFile(user, otherCompanyId, receipt.id)).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(
      store.setReceiptLink(user, otherCompanyId, receipt.id, null, otherTransaction),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      store.setReceiptLink(user, companyId, receipt.id, null, otherTransaction),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      database.query("UPDATE receipt SET transaction_id = $1 WHERE id = $2", [
        otherTransaction,
        receipt.id,
      ]),
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("links and unlinks idempotently with an audit trail while preserving file and books", async () => {
    const receipt = await store.uploadReceipt(
      user,
      companyId,
      file("link.pdf", Buffer.from("%PDF-1.4\nLink receipt\n%%EOF")),
    );
    const before = await database.query("SELECT * FROM statement_transaction ORDER BY id");
    await store.setReceiptLink(user, companyId, receipt.id, null, transaction);
    await store.setReceiptLink(user, companyId, receipt.id, null, transaction);
    await expect(
      store.setReceiptLink(user, companyId, receipt.id, null, alternative),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      store.setReceiptLink(user, companyId, receipt.id, alternative, null),
    ).rejects.toMatchObject({ code: "conflict" });
    await store.setReceiptLink(user, companyId, receipt.id, transaction, null);
    await store.setReceiptLink(user, companyId, receipt.id, transaction, null);
    expect(
      (await store.readReceiptFile(user, companyId, receipt.id)).receipt.transactionId,
    ).toBeNull();
    expect((await store.readReceiptFile(user, companyId, receipt.id)).bytes).toEqual(
      Buffer.from("%PDF-1.4\nLink receipt\n%%EOF"),
    );
    expect(
      (
        await database.query(
          "SELECT previous_transaction_id, transaction_id FROM receipt_link_event WHERE receipt_id = $1 ORDER BY changed_at",
          [receipt.id],
        )
      ).rows,
    ).toEqual([
      { previous_transaction_id: null, transaction_id: transaction },
      { previous_transaction_id: transaction, transaction_id: null },
    ]);
    expect((await database.query("SELECT * FROM statement_transaction ORDER BY id")).rows).toEqual(
      before.rows,
    );
    expect(
      (await database.query("SELECT count(*)::int AS count FROM statement_expense")).rows,
    ).toEqual([{ count: 0 }]);
  });

  it("serializes concurrent decisions so one receipt has one confirmed transaction", async () => {
    const receipt = await store.uploadReceipt(
      user,
      companyId,
      file("concurrent.pdf", Buffer.from("%PDF-1.4\nConcurrent receipt\n%%EOF")),
    );
    const results = await Promise.allSettled([
      store.setReceiptLink(user, companyId, receipt.id, null, transaction),
      store.setReceiptLink(user, companyId, receipt.id, null, alternative),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });
    expect([transaction, alternative]).toContain(
      (await store.readReceiptFile(user, companyId, receipt.id)).receipt.transactionId,
    );
  });

  it("attaches personal evidence once and prevents conflicting or cross-company links", async () => {
    const expense = randomUUID();
    const otherExpense = randomUUID();
    for (const [id, company] of [
      [expense, companyId],
      [otherExpense, otherCompanyId],
    ]) {
      const categories = await database.query<{ id: string }>(
        "SELECT id FROM company_expense_category WHERE company_id = $1 LIMIT 1",
        [company],
      );
      const parties = await database.query<{ id: string }>(
        "SELECT id FROM company_party WHERE company_id = $1 LIMIT 1",
        [company],
      );
      await database.query(
        "INSERT INTO personal_expense (id, company_id, paid_by, recorded_by, party_id, approval_id, approval_hash, supplier, expense_date, currency, minor_units, category, purpose) VALUES ($1,$2,$3,$3,$4,$1,'synthetic-hash','Synthetic supplier','2026-12-03','GBP',2400,$5,'Hosting')",
        [id, company, user, parties.rows[0]?.id, categories.rows[0]?.id],
      );
    }
    const receipt = await store.uploadReceipt(
      user,
      companyId,
      file("personal.pdf", Buffer.from("%PDF-1.4\nPersonal\n%%EOF")),
    );
    await expect(
      store.attachPersonalReceipt(outsider, companyId, receipt.id, expense),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      store.attachPersonalReceipt(user, companyId, receipt.id, otherExpense),
    ).rejects.toMatchObject({ code: "validation" });
    await store.attachPersonalReceipt(user, companyId, receipt.id, expense);
    await store.attachPersonalReceipt(user, companyId, receipt.id, expense);
    expect((await store.readReceiptFile(user, companyId, receipt.id)).receipt).toMatchObject({
      personalExpenseId: expense,
      transactionId: null,
    });
    await expect(
      store.setReceiptLink(user, companyId, receipt.id, null, transaction),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      (
        await database.query(
          "SELECT count(*)::int AS count FROM receipt_link_event WHERE receipt_id = $1",
          [receipt.id],
        )
      ).rows,
    ).toEqual([{ count: 1 }]);
    expect(
      (
        await database.query("SELECT minor_units::text FROM personal_expense WHERE id = $1", [
          expense,
        ])
      ).rows,
    ).toEqual([{ minor_units: "2400" }]);
    const contested = await store.uploadReceipt(
      user,
      companyId,
      file("contested.pdf", Buffer.from("%PDF-1.4\nContested\n%%EOF")),
    );
    const outcomes = await Promise.allSettled([
      store.attachPersonalReceipt(user, companyId, contested.id, expense),
      store.setReceiptLink(user, companyId, contested.id, null, transaction),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((outcome) => outcome.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });
    const bankReceipt = await store.uploadReceipt(
      user,
      companyId,
      file("bank.pdf", Buffer.from("%PDF-1.4\nBank\n%%EOF")),
    );
    await store.setReceiptLink(user, companyId, bankReceipt.id, null, transaction);
    await expect(
      store.attachPersonalReceipt(user, companyId, bankReceipt.id, expense),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("unlinks personal evidence idempotently, audits the change, and preserves files and financial records", async () => {
    const expense = randomUUID();
    const replacement = randomUUID();
    const otherExpense = randomUUID();
    for (const [id, company] of [
      [expense, companyId],
      [replacement, companyId],
      [otherExpense, otherCompanyId],
    ]) {
      const category = await database.query<{ id: string }>(
        "SELECT id FROM company_expense_category WHERE company_id = $1 LIMIT 1",
        [company],
      );
      const party = await database.query<{ id: string }>(
        "SELECT id FROM company_party WHERE company_id = $1 LIMIT 1",
        [company],
      );
      await database.query(
        "INSERT INTO personal_expense (id, company_id, paid_by, recorded_by, party_id, approval_id, approval_hash, supplier, expense_date, currency, minor_units, category, purpose) VALUES ($1,$2,$3,$3,$4,$1,'synthetic-hash','Synthetic supplier','2026-12-03','GBP',2400,$5,'Hosting')",
        [id, company, user, party.rows[0]?.id, category.rows[0]?.id],
      );
    }
    const receipt = await store.uploadReceipt(
      user,
      companyId,
      file("unlink.pdf", Buffer.from("%PDF-1.4\nUnlink personal\n%%EOF")),
    );
    await store.attachPersonalReceipt(user, companyId, receipt.id, expense);
    const beforeFile = await store.readReceiptFile(user, companyId, receipt.id);
    const financialTables = [
      "personal_expense",
      "statement_transaction",
      "statement_expense",
      "director_loan_advance",
      "director_loan_repayment",
    ];
    const before = await Promise.all(
      financialTables.map(
        async (table) => (await database.query(`SELECT * FROM ${table} ORDER BY 1`)).rows,
      ),
    );
    await expect(
      store.unlinkPersonalReceipt(outsider, companyId, receipt.id, expense),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      store.unlinkPersonalReceipt(user, otherCompanyId, receipt.id, expense),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      store.unlinkPersonalReceipt(user, companyId, receipt.id, randomUUID()),
    ).rejects.toMatchObject({ code: "conflict" });
    await Promise.all([
      store.unlinkPersonalReceipt(user, companyId, receipt.id, expense),
      store.unlinkPersonalReceipt(user, companyId, receipt.id, expense),
    ]);
    const afterFile = await store.readReceiptFile(user, companyId, receipt.id);
    expect(afterFile).toEqual({
      bytes: beforeFile.bytes,
      receipt: { ...beforeFile.receipt, personalExpenseId: null },
    });
    expect(
      (
        await database.query(
          "SELECT changed_by, previous_personal_expense_id, personal_expense_id FROM receipt_link_event WHERE receipt_id = $1 ORDER BY changed_at",
          [receipt.id],
        )
      ).rows,
    ).toEqual([
      { changed_by: user, previous_personal_expense_id: null, personal_expense_id: expense },
      { changed_by: user, previous_personal_expense_id: expense, personal_expense_id: null },
    ]);
    expect(
      await Promise.all(
        financialTables.map(
          async (table) => (await database.query(`SELECT * FROM ${table} ORDER BY 1`)).rows,
        ),
      ),
    ).toEqual(before);
    await expect(
      store.unlinkPersonalReceipt(user, companyId, receipt.id, randomUUID()),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      store.unlinkPersonalReceipt(user, companyId, receipt.id, otherExpense),
    ).rejects.toMatchObject({ code: "validation" });
    await store.attachPersonalReceipt(user, companyId, receipt.id, replacement);
    await expect(
      store.unlinkPersonalReceipt(user, companyId, receipt.id, expense),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      (await store.readReceiptFile(user, companyId, receipt.id)).receipt.personalExpenseId,
    ).toBe(replacement);
    await store.unlinkPersonalReceipt(user, companyId, receipt.id, replacement);
    await store.setReceiptLink(user, companyId, receipt.id, null, transaction);
    await expect(
      store.unlinkPersonalReceipt(user, companyId, receipt.id, expense),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await store.readReceiptFile(user, companyId, receipt.id)).receipt.transactionId).toBe(
      transaction,
    );
  });

  it("rejects unsupported, empty, oversized and disguised uploads before storing them", async () => {
    const before = await store.listReceipts(user, companyId);
    for (const invalid of [
      file("receipt.pdf", Buffer.from("<html>not a receipt</html>")),
      file("empty.pdf", Buffer.alloc(0)),
      file("large.pdf", Buffer.alloc(RECEIPT_MAX_BYTES + 1)),
      file("receipt.pdf", Buffer.from("%PDF-1.4\ntruncated")),
    ])
      await expect(store.uploadReceipt(user, companyId, invalid)).rejects.toMatchObject({
        code: "validation",
      });
    expect(await store.listReceipts(user, companyId)).toEqual(before);
  });

  it("stores new uploads in S3/R2 when configured while still reading existing PostgreSQL receipts", async () => {
    const objects = new Map<string, Buffer>();
    const put = vi.fn(async (key: string, bytes: Buffer) => {
      objects.set(key, Buffer.from(bytes));
    });
    const get = vi.fn(async (key: string) => {
      const data = objects.get(key);
      if (!data) throw new Error(`Missing object ${key}`);
      return data;
    });
    const objectStore = receiptStore(database, { prefix: "receipts", put, get });

    // Existing Postgres-stored receipt remains readable when object storage is enabled.
    const pgPdf = Buffer.from("%PDF-1.4\nPostgres stored receipt\n%%EOF");
    const pgUploaded = await store.uploadReceipt(user, companyId, file("pg.pdf", pgPdf));
    expect((await objectStore.readReceiptFile(user, companyId, pgUploaded.id)).bytes).toEqual(
      pgPdf,
    );

    // New upload goes to object storage with NULL file_bytes in Postgres.
    const s3Pdf = Buffer.from("%PDF-1.4\nObject stored receipt\n%%EOF");
    const s3Uploaded = await objectStore.uploadReceipt(user, companyId, file("r2.pdf", s3Pdf));
    expect(put).toHaveBeenCalledTimes(1);

    const dbRow = (
      await database.query<{ file_bytes: Buffer | null; storage_key: string | null }>(
        "SELECT file_bytes, storage_key FROM receipt WHERE id = $1",
        [s3Uploaded.id],
      )
    ).rows[0];
    expect(dbRow?.file_bytes).toBeNull();
    expect(dbRow?.storage_key).toMatch(new RegExp(`^receipts/${companyId}/[a-f0-9]{64}$`));

    // Re-uploading the exact same receipt is idempotent and skips a second object write.
    const duplicate = await objectStore.uploadReceipt(user, companyId, file("r2-dup.pdf", s3Pdf));
    expect(duplicate.id).toBe(s3Uploaded.id);
    expect(put).toHaveBeenCalledTimes(1);

    // Reading back fetches from object storage and verifies the hash.
    expect((await objectStore.readReceiptFile(user, companyId, s3Uploaded.id)).bytes).toEqual(
      s3Pdf,
    );
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("extracts and persists local PDF metadata on upload and falls back gracefully for images", async () => {
    const digitalPdf = buildTextPdf([
      "TAX INVOICE",
      "Acme Cloud Ltd",
      "Invoice No: INV-2026-0412",
      "Invoice Date: 12 April 2026",
      "Subtotal GBP 100.00",
      "VAT 20% GBP 20.00",
      "Amount due GBP 120.00",
    ]);

    const uploadedPdf = await store.uploadReceipt(
      user,
      companyId,
      file("acme-invoice.pdf", digitalPdf, "application/pdf"),
    );

    const expectedExtracted = {
      source: "pdf-text",
      extractorId: "local",
      supplier: "Acme Cloud Ltd",
      date: "2026-04-12",
      total: { currency: "GBP", minorUnits: "12000" },
      vat: { currency: "GBP", minorUnits: "2000" },
      reference: "INV-2026-0412",
    };

    expect(uploadedPdf.extracted).toEqual(expectedExtracted);
    expect(
      (await store.readReceiptFile(user, companyId, uploadedPdf.id)).receipt.extracted,
    ).toEqual(expectedExtracted);
    expect(
      (await store.listReceipts(user, companyId)).find((item) => item.id === uploadedPdf.id)
        ?.extracted,
    ).toEqual(expectedExtracted);

    // Valid PNG image skips PDF parsing and falls back to filename hints cleanly.
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90,
      0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8,
      0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00,
      0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    const uploadedPng = await store.uploadReceipt(
      user,
      companyId,
      file("2026-05-01_vercel_hosting.png", pngBytes, "image/png"),
    );
    expect(uploadedPng.extracted).toEqual({
      source: "filename",
      extractorId: "local",
      supplier: "vercel hosting",
      date: "2026-05-01",
    });
  });
});

/**
 * Builds a minimal standards-compliant single-page PDF containing plain text lines so `unpdf`
 * exercises real local PDF text extraction in Postgres integration tests without binary fixtures.
 */
function buildTextPdf(lines: readonly string[]): Buffer {
  const escaped = lines.map((line) => line.replace(/[()\\]/g, "\\$&"));
  const textOps = [
    "BT",
    "/F1 12 Tf",
    "72 740 Td",
    ...escaped.flatMap((line, index) =>
      index === 0 ? [`(${line}) Tj`] : ["0 -16 Td", `(${line}) Tj`],
    ),
    "ET",
  ].join("\n");

  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(textOps, "latin1")} >>\nstream\n${textOps}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];

  let body = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += obj;
  }
  const xrefOffset = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length + 1}\n`;
  body += "0000000000 65535 f \n";
  for (let i = 1; i < offsets.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}
