import { randomUUID } from "node:crypto";
import type { InvoiceTerms } from "@ambial/core/invoices";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MatchPaymentInput } from "../../lib/payments";
import type { BusinessProfile } from "../../lib/business-profile";
import { migrate } from "../../scripts/migrate.mjs";
import { companyStore } from "../company-store";
import { statementStore } from "../imports/statement-store";
import { invoiceStore } from "../invoice-store";
import { directorLoanStore } from "../director-loans/store";
import { paymentStore } from "./store";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const party = {
  name: "Synthetic company",
  addressLine1: "1 Example Road",
  addressLine2: "",
  city: "London",
  postalCode: "E1 1AA",
  country: "UK",
  email: "company@example.test",
};
const terms: InvoiceTerms = {
  customer: party.name,
  buyer: { ...party, id: "customer" },
  seller: party,
  description: "Synthetic services",
  amount: "123.45",
  currency: "GBP",
  issueDate: "2026-11-01",
  dueDate: "2026-11-30",
};

describe.skipIf(!databaseUrl)("Persistent invoice payment matching", () => {
  const schema = `payment_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const payments = paymentStore(database);
  const statements = statementStore(database);
  const invoices = invoiceStore(database);
  const user = randomUUID();
  const outsider = randomUUID();

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $2, $5, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [user, "Synthetic founder", "payment@example.test", outsider, "payment-other@example.test"],
    );
  });
  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  async function company(businessProfile?: BusinessProfile) {
    return (await companyStore(database).createCompany(user, "Payment company", businessProfile))
      .id;
  }
  async function invoice(companyId: string, changes: Partial<InvoiceTerms> = {}, issue = true) {
    const draft = await invoices.createDraft(user, companyId, { ...terms, ...changes });
    return issue ? invoices.issue(user, companyId, draft.id, draft.version, draft.invoice) : draft;
  }
  async function payment(
    companyId: string,
    options: {
      type?: string;
      amount?: string;
      currency?: string;
      date?: string;
      reference?: string;
    } = {},
  ) {
    const {
      type = "TOPUP",
      amount = "123.45",
      currency = "GBP",
      date = "2026-11-03",
      reference = "",
    } = options;
    const input = [
      "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate",
      `${date},${randomUUID()},${type},COMPLETED,Synthetic payment,${reference},${currency} wallet,${currency},${amount},${amount},${currency},${amount},0.00,${currency},${amount},`,
    ].join("\n");
    const preview = await statements.preview(user, companyId, input);
    await statements.confirm(user, companyId, input, preview.fileHash);
    const row = (await statements.listTransactions(user, companyId)).find(
      (row) => row.transactionId === preview.rows[0]?.transactionId,
    );
    if (!row) throw new Error("Synthetic payment unavailable.");
    return row;
  }
  async function setup(businessProfile?: BusinessProfile) {
    const companyId = await company(businessProfile);
    const issued = await invoice(companyId);
    const transaction = await payment(companyId, { reference: `Payment for ${issued.number}.` });
    const input: MatchPaymentInput = {
      approvalId: randomUUID(),
      invoiceId: issued.id,
      invoiceVersion: issued.version,
      transactionId: transaction.id,
      evidenceHash: transaction.evidenceHash,
    };
    return { companyId, issued, transaction, input };
  }
  async function saved(companyId: string) {
    return (
      await database.query("SELECT * FROM invoice_payment_match WHERE company_id = $1", [companyId])
    ).rows;
  }

  it("lists exact eligible issued invoices with a reference hint, persists approval separately and retries once", async () => {
    const { companyId, issued, transaction, input } = await setup();
    await invoice(companyId, {}, false);
    await invoice(companyId, { amount: "123.44" });
    await invoice(companyId, { currency: "EUR" });
    await invoice(companyId, { issueDate: "2026-11-04" });
    await invoice(await company());
    expect(await payments.listPaymentCandidates(user, companyId, transaction.id)).toEqual([
      {
        invoiceId: issued.id,
        version: issued.version,
        number: issued.number,
        customer: terms.customer,
        amount: { currency: "GBP", minorUnits: "12345" },
        referenceMatch: true,
      },
    ]);
    const before = (
      await database.query("SELECT terms, version FROM invoice WHERE id = $1", [issued.id])
    ).rows;
    await payments.matchPayment(user, companyId, input);
    const original = await saved(companyId);
    await payments.matchPayment(user, companyId, input);
    expect(await saved(companyId)).toEqual(original);
    expect(original).toMatchObject([
      {
        transaction_id: transaction.id,
        invoice_id: issued.id,
        company_id: companyId,
        evidence_hash: transaction.evidenceHash,
        invoice_version: issued.version,
        approved_by: user,
      },
    ]);
    expect(
      (await database.query("SELECT terms, version FROM invoice WHERE id = $1", [issued.id])).rows,
    ).toEqual(before);
    expect(await payments.listPaymentCandidates(user, companyId, transaction.id)).toEqual([]);
    const another = await payment(companyId);
    expect(await payments.listPaymentCandidates(user, companyId, another.id)).toEqual([]);
  });

  it("tracks only confirmed advances through the report date, exactly and in their own currencies", async () => {
    const companyId = await company({ countryCode: "GB", businessType: "uk-ltd" });
    const otherCompany = await company();
    const loans = directorLoanStore(database);
    const earlier = await payment(companyId, {
      currency: "EUR",
      amount: "90071992547409.99",
      date: "2026-10-31",
    });
    const later = await payment(companyId, { currency: "EUR", amount: "0.01", date: "2026-11-02" });
    const sterling = await payment(companyId, { currency: "GBP", amount: "45.00" });
    const earlierApprovalId = randomUUID();
    const record = (receipt: typeof earlier, approvalId = randomUUID()) =>
      loans.recordDirectorLoan(user, companyId, {
        transactionId: receipt.id,
        evidenceHash: receipt.evidenceHash,
        approvalId,
      });
    expect(await loans.listDirectorLoanBalances(user, companyId, "2026-11-30")).toEqual([]);
    await expect(
      loans.recordDirectorLoan(user, companyId, {
        transactionId: earlier.id,
        evidenceHash: "stale",
        approvalId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      loans.recordDirectorLoan(user, otherCompany, {
        transactionId: earlier.id,
        evidenceHash: earlier.evidenceHash,
        approvalId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      loans.listDirectorLoanBalances(outsider, companyId, "2026-11-30"),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(record(await payment(companyId, { type: "EXCHANGE" }))).rejects.toMatchObject({
      code: "validation",
    });
    await Promise.all([
      record(earlier, earlierApprovalId),
      record(earlier, earlierApprovalId),
      record(later),
      record(sterling),
    ]);
    expect(await loans.listDirectorLoanBalances(user, companyId, "2026-10-31")).toEqual([
      { currency: "EUR", minorUnits: "9007199254740999" },
    ]);
    expect(await loans.listDirectorLoanBalances(user, companyId, "2026-11-30")).toEqual([
      { currency: "EUR", minorUnits: "9007199254741000" },
      { currency: "GBP", minorUnits: "4500" },
    ]);
    expect(await loans.listDirectorLoanBalances(user, otherCompany, "2026-11-30")).toEqual([]);
    const stored = (await statements.listTransactions(user, companyId)).find(
      (r) => r.id === earlier.id,
    );
    expect(stored).toMatchObject({
      directorLoan: true,
      paymentEligible: false,
      balance: earlier.balance,
      evidenceHash: earlier.evidenceHash,
    });
    await database.query(
      "INSERT INTO company_member (company_id,user_id,role) VALUES ($1,$2,'owner')",
      [companyId, outsider],
    );
    await expect(
      loans.recordDirectorLoan(outsider, companyId, {
        transactionId: earlier.id,
        evidenceHash: earlier.evidenceHash,
        approvalId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("allows only one treatment when invoice matching and loan recording race for a receipt", async () => {
    const { companyId, input, transaction } = await setup({
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const loans = directorLoanStore(database);
    const loan = {
      transactionId: transaction.id,
      evidenceHash: transaction.evidenceHash,
      approvalId: randomUUID(),
    };
    const results = await Promise.allSettled([
      payments.matchPayment(user, companyId, input),
      loans.recordDirectorLoan(user, companyId, loan),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });
    expect(await payments.listPaymentCandidates(user, companyId, transaction.id)).toEqual([]);
    const matches = await saved(companyId);
    const balances = await loans.listDirectorLoanBalances(user, companyId, "2026-11-30");
    expect(matches.length + balances.length).toBe(1);
    if (matches.length) {
      await expect(loans.recordDirectorLoan(user, companyId, loan)).rejects.toMatchObject({
        code: "conflict",
      });
    } else {
      await expect(payments.matchPayment(user, companyId, input)).rejects.toMatchObject({
        code: "conflict",
      });
    }
  });

  it("treats invoice references as complete identifiers inside free text", async () => {
    const companyId = await company();
    const issued = await invoice(companyId);
    for (const [reference, matches] of [
      [`Paid (${issued.number?.toLowerCase()}) thanks`, true],
      [`${issued.number}0`, false],
      [`X${issued.number}`, false],
      [`ABC-${issued.number}`, false],
      [`${issued.number}_extra`, false],
      ["", false],
    ] as const) {
      const transaction = await payment(companyId, { reference });
      expect(
        (await payments.listPaymentCandidates(user, companyId, transaction.id))[0]?.referenceMatch,
      ).toBe(matches);
    }
  });

  it("rejects stale evidence/version and only accepts positive provider incoming movements", async () => {
    const { companyId, input } = await setup();
    await expect(
      payments.matchPayment(user, companyId, { ...input, evidenceHash: "stale" }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      payments.matchPayment(user, companyId, { ...input, invoiceVersion: 1 }),
    ).rejects.toMatchObject({ code: "conflict" });
    for (const options of [
      { type: "EXCHANGE" },
      { type: "CARD_PAYMENT" },
      { type: "FEE" },
      { amount: "-123.45" },
      { amount: "0.00" },
      { amount: "123.44" },
      { currency: "EUR" },
      { date: "2026-10-31" },
    ]) {
      const transaction = await payment(companyId, options);
      expect(await payments.listPaymentCandidates(user, companyId, transaction.id)).toEqual([]);
      await expect(
        payments.matchPayment(user, companyId, {
          ...input,
          transactionId: transaction.id,
          evidenceHash: transaction.evidenceHash,
        }),
      ).rejects.toMatchObject({ code: "validation" });
    }
    expect(await saved(companyId)).toEqual([]);
  });

  it("rejects drafts and already-paid invoices without modifying terms", async () => {
    const { companyId, input } = await setup();
    const draft = await invoice(companyId, {}, false);
    await expect(
      payments.matchPayment(user, companyId, {
        ...input,
        invoiceId: draft.id,
        invoiceVersion: draft.version,
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await database.query("UPDATE invoice SET terms = terms || $2::jsonb WHERE id = $1", [
      input.invoiceId,
      JSON.stringify({ payment: { lineId: "previous", approvedAt: "2026-11-02" } }),
    ]);
    await expect(payments.matchPayment(user, companyId, input)).rejects.toMatchObject({
      code: "validation",
    });
    expect(await payments.listPaymentCandidates(user, companyId, input.transactionId)).toEqual([]);
  });

  it("serializes concurrent retries and rejects both forms of competing one-to-one approvals", async () => {
    const { companyId, input } = await setup();
    await Promise.all([
      payments.matchPayment(user, companyId, input),
      payments.matchPayment(user, companyId, input),
    ]);
    expect(await saved(companyId)).toHaveLength(1);
    const otherInvoice = await invoice(companyId);
    await expect(
      payments.matchPayment(user, companyId, {
        ...input,
        invoiceId: otherInvoice.id,
        invoiceVersion: otherInvoice.version,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    const another = await setup();
    const second = await payment(another.companyId);
    const results = await Promise.allSettled([
      payments.matchPayment(user, another.companyId, another.input),
      payments.matchPayment(user, another.companyId, {
        ...another.input,
        transactionId: second.id,
        evidenceHash: second.evidenceHash,
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });
    expect(await saved(another.companyId)).toHaveLength(1);
  });

  it("rechecks membership and company ownership at confirmation, with composite database constraints", async () => {
    const first = await setup();
    const second = await setup();
    await expect(
      payments.listPaymentCandidates(outsider, first.companyId, first.transaction.id),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      payments.matchPayment(outsider, first.companyId, first.input),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      payments.matchPayment(user, first.companyId, { ...first.input, invoiceId: second.issued.id }),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      payments.matchPayment(user, first.companyId, {
        ...first.input,
        transactionId: second.transaction.id,
      }),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      database.query(
        "INSERT INTO invoice_payment_match (company_id, transaction_id, invoice_id, evidence_hash, invoice_version, approved_by) VALUES ($1,$2,$3,$4,$5,$6)",
        [
          first.companyId,
          first.transaction.id,
          second.issued.id,
          first.transaction.evidenceHash,
          first.issued.version,
          user,
        ],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      database.query(
        "INSERT INTO invoice_payment_match (company_id, transaction_id, invoice_id, evidence_hash, invoice_version, approved_by) VALUES ($1,$2,$3,$4,$5,$6)",
        [
          first.companyId,
          second.transaction.id,
          first.issued.id,
          first.transaction.evidenceHash,
          first.issued.version,
          user,
        ],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    await database.query("DELETE FROM company_member WHERE company_id = $1 AND user_id = $2", [
      first.companyId,
      user,
    ]);
    await expect(payments.matchPayment(user, first.companyId, first.input)).rejects.toMatchObject({
      code: "not-found",
    });
    expect(await saved(first.companyId)).toEqual([]);
  });

  it("keeps high-value candidate amounts exact without rounding a nearby invoice", async () => {
    const companyId = await company();
    const issued = await invoice(companyId, { amount: "9007199254740993.01" });
    await invoice(companyId, { amount: "9007199254740993.02" });
    const transaction = await payment(companyId, { amount: "9007199254740993.01" });
    expect(await payments.listPaymentCandidates(user, companyId, transaction.id)).toMatchObject([
      { invoiceId: issued.id, amount: { minorUnits: "900719925474099301" } },
    ]);
    await payments.matchPayment(user, companyId, {
      approvalId: randomUUID(),
      invoiceId: issued.id,
      invoiceVersion: issued.version,
      transactionId: transaction.id,
      evidenceHash: transaction.evidenceHash,
    });
    expect(await saved(companyId)).toHaveLength(1);
  });

  it("serializes two different invoice approvals for the same payment", async () => {
    const { companyId, input } = await setup();
    const second = await invoice(companyId);
    const results = await Promise.allSettled([
      payments.matchPayment(user, companyId, input),
      payments.matchPayment(user, companyId, {
        ...input,
        approvalId: randomUUID(),
        invoiceId: second.id,
        invoiceVersion: second.version,
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });
    expect(await saved(companyId)).toHaveLength(1);
  });
});
