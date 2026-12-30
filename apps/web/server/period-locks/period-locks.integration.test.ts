import { randomUUID } from "node:crypto";
import type { InvoiceTerms } from "@ambial/core/invoices";
import { ukVatRates } from "@ambial/countries/gb";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { toInvoiceLineTax } from "../../lib/vat";
import { migrate } from "../../scripts/migrate.mjs";
import { categoryStore } from "../categories/store";
import { companyStore } from "../company-store";
import { directorLoanStore } from "../director-loans/store";
import { expenseStore } from "../expenses/store";
import { statementStore } from "../imports/statement-store";
import { invoiceStore } from "../invoice-store";
import { openingBalanceStore } from "../opening-balances/store";
import { paymentStore } from "../payments/store";
import { personalExpenseStore } from "../personal-expenses/store";
import { receiptStore } from "../receipts/store";
import { bankTreatmentStore } from "../treatments/store";
import { periodLockStore } from "./store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const gbLtd = { countryCode: "GB", businessType: "limited-company" } as const;

const seller = {
  name: "Lock Test Studio Ltd",
  email: "accounts@locktest.example",
  addressLine1: "10 High Street",
  addressLine2: "",
  city: "London",
  postalCode: "SW1A 1AA",
  country: "United Kingdom",
  vatNumber: "GB364698938",
};

const buyer = {
  id: "buyer-1",
  name: "Client Co Ltd",
  email: "ap@client.example",
  addressLine1: "20 Client Road",
  addressLine2: "",
  city: "Manchester",
  postalCode: "M1 1AE",
  country: "United Kingdom",
};

const HEADER =
  "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate";

function minimalPdf(): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >> endobj\n%%EOF\n",
  );
}

function invoiceTerms(issueDate: string, description: string, withVat = true): InvoiceTerms {
  return {
    customer: buyer.name,
    buyer,
    seller,
    description,
    amount: "0.00",
    currency: "GBP",
    issueDate,
    dueDate: issueDate,
    sections: [
      {
        id: "s1",
        title: "Services",
        lines: [
          {
            id: "l1",
            description,
            quantity: "1",
            unit: "project",
            rate: "500.00",
            ...(withVat ? { tax: toInvoiceLineTax(ukVatRates.standard20) } : {}),
          },
        ],
      },
    ],
  };
}

describe.skipIf(!databaseUrl)("Company lock dates end-to-end", () => {
  const schema = `period_lock_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });

  const companies = companyStore(database);
  const settings = categoryStore(database);
  const locks = periodLockStore(database);
  const statements = statementStore(database);
  const expenses = expenseStore(database);
  const treatments = bankTreatmentStore(database);
  const loans = directorLoanStore(database);
  const payments = paymentStore(database);
  const invoices = invoiceStore(database);
  const personal = personalExpenseStore(database);
  const openings = openingBalanceStore(database);
  const receipts = receiptStore(database);

  const user = randomUUID();
  const outsider = randomUUID();
  let companyId: string;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $5, $6, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [user, "Founder", "lock-owner@example.test", outsider, "Outsider", "lock-other@example.test"],
    );
    companyId = (await companies.createCompany(user, "Lock Test Studio Ltd", gbLtd)).id;
    await settings.saveCompanySettings(user, companyId, {
      vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
      seller,
    });
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("checks readiness, enforces lock date across all financial stores, allows open credit notes/receipts/duplicate re-imports, and audits unlocks immutably", async () => {
    // 1) Seed March activity before locking up to 2026-03-31 (Revolut CSVs are ordered newest-first)
    const marchRows = [
      "2026-03-15,tx-mar-in,TOPUP,COMPLETED,Client Co Ltd,INV-001,Main GBP,GBP,600.00,600.00,GBP,600.00,0.00,GBP,1465.00,",
      "2026-03-10,tx-mar-pending,CARD_PAYMENT,COMPLETED,Coffee Shop,,Main GBP,GBP,-15.00,-15.00,GBP,-15.00,0.00,GBP,865.00,",
      "2026-03-05,tx-mar-exp,CARD_PAYMENT,COMPLETED,Cloud Host,,Main GBP,GBP,-120.00,-120.00,GBP,-120.00,0.00,GBP,880.00,",
    ];
    const marchCsv = [HEADER, ...marchRows].join("\n");
    const preview1 = await statements.preview(user, companyId, marchCsv);
    await statements.confirm(user, companyId, marchCsv, preview1.fileHash);

    const txs = await statements.listTransactions(user, companyId);
    const txExp = txs.find((r) => r.transactionId === "tx-mar-exp");
    const txPending = txs.find((r) => r.transactionId === "tx-mar-pending");
    const txIn = txs.find((r) => r.transactionId === "tx-mar-in");
    if (!txExp || !txPending || !txIn) throw new Error("Expected seeded March transactions");

    const cats = (await settings.loadCategories(user, companyId)).items.filter((c) => !c.archived);
    const cat1 = cats[0];
    const cat2 = cats[1];
    if (!cat1 || !cat2) throw new Error("Expected default company categories");

    // Approve one March expense WITHOUT a VAT rate (so readiness catches both pending tx & unrated VAT)
    await expenses.recordExpense(user, companyId, {
      transactionId: txExp.id,
      evidenceHash: txExp.evidenceHash,
      category: cat1.id,
      categoryName: cat1.name,
      expenseDescription: "Hosting",
    });

    // Save a March opening balance, a March personal expense, an issued March invoice, and a March draft
    const opening = await openings.saveOpeningBalance(user, companyId, {
      accountKind: "wallet",
      provider: "revolut",
      account: "Main GBP",
      currency: "GBP",
      amount: "1000.00",
      asOfDate: "2026-03-01",
    });
    const personalMar = await personal.recordPersonalExpense(user, companyId, {
      approvalId: randomUUID(),
      supplier: "Trainline",
      date: "2026-03-12",
      amount: { currency: "GBP", minorUnits: "4500" },
      category: cat2.id,
      categoryName: cat2.name,
      purpose: "Client visit",
      receiptId: null,
      vatRateId: ukVatRates.zero.id,
    });
    const draftIssued = await invoices.createDraft(
      user,
      companyId,
      invoiceTerms("2026-03-10", "March sprint", true),
    );
    const invMar = await invoices.issue(
      user,
      companyId,
      draftIssued.id,
      draftIssued.version,
      draftIssued.invoice,
    );
    const draftMar = await invoices.createDraft(
      user,
      companyId,
      invoiceTerms("2026-03-25", "Unissued March draft", true),
    );

    // 2) Readiness check catches pending bank tx (txPending + txIn = 2), draftMar (1), unrated VAT (txExp = 1)
    const readiness = await locks.loadReadiness(user, companyId, "2026-03-31");
    expect(readiness).toMatchObject({
      throughDate: "2026-03-31",
      pendingBankTransactions: 2,
      draftInvoices: 1,
      unratedVatItems: 1,
      totalWarnings: 4,
    });

    // Guards on membership & invalid date
    await expect(
      locks.updateLockDate(outsider, companyId, { lockDate: "2026-03-31" }),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      locks.updateLockDate(user, companyId, { lockDate: "2026-02-30" }),
    ).rejects.toMatchObject({ code: "validation" });

    // 3) Lock books up to 2026-03-31 (and verify idempotent re-lock creates no duplicate history)
    const locked = await locks.updateLockDate(user, companyId, {
      lockDate: "2026-03-31",
      reason: "Q1 2026 VAT return filed",
    });
    expect(locked.lockDate).toBe("2026-03-31");
    expect(locked.history).toHaveLength(1);
    expect((await companies.getCompany(user, companyId))?.lockDate).toBe("2026-03-31");

    const idempotent = await locks.updateLockDate(user, companyId, { lockDate: "2026-03-31" });
    expect(idempotent.history).toHaveLength(1);

    // 4) Every financial mutation on or before 2026-03-31 is rejected with conflict
    await expect(
      expenses.recordExpense(user, companyId, {
        transactionId: txPending.id,
        evidenceHash: txPending.evidenceHash,
        category: cat1.id,
        categoryName: cat1.name,
        expenseDescription: "Coffee",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      expenses.changeExpenseCategories(user, companyId, {
        approvalId: randomUUID(),
        category: cat2.id,
        categoryName: cat2.name,
        transactions: [
          {
            transactionId: txExp.id,
            evidenceHash: txExp.evidenceHash,
            category: cat1.id,
            categoryName: cat1.name,
            categoryRevision: 0,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      treatments.reverseExpense(user, companyId, {
        transactionId: txExp.id,
        evidenceHash: txExp.evidenceHash,
        reason: "Try reversing locked expense",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      treatments.recordTreatment(user, companyId, {
        approvalId: randomUUID(),
        transactionId: txIn.id,
        evidenceHash: txIn.evidenceHash,
        kind: "other-income",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      payments.matchPayment(user, companyId, {
        transactionId: txIn.id,
        evidenceHash: txIn.evidenceHash,
        invoiceId: invMar.id,
        invoiceVersion: invMar.version,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      loans.recordDirectorLoans(user, companyId, [
        { transactionId: txIn.id, evidenceHash: txIn.evidenceHash },
      ]),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      personal.recordPersonalExpense(user, companyId, {
        approvalId: randomUUID(),
        supplier: "Bookshop",
        date: "2026-03-31",
        amount: { currency: "GBP", minorUnits: "2000" },
        category: cat2.id,
        categoryName: cat2.name,
        purpose: "Reference book",
        receiptId: null,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      personal.reversePersonalExpense(user, companyId, {
        expenseId: personalMar.id,
        amount: personalMar.amount,
        reason: "Try reversing locked personal expense",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      invoices.issue(user, companyId, draftMar.id, draftMar.version, draftMar.invoice),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      invoices.voidInvoice(
        user,
        companyId,
        invMar.id,
        invMar.version,
        "Try voiding locked invoice",
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      invoices.issueCreditNote(user, companyId, invMar.id, invMar.version, {
        issueDate: "2026-03-31",
        reason: "Backdated into locked period",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      openings.saveOpeningBalance(user, companyId, {
        accountKind: "wallet",
        provider: "revolut",
        account: "Main GBP",
        currency: "GBP",
        amount: "999.00",
        asOfDate: "2026-04-01", // Existing wallet opening is on 2026-03-01 (locked!)
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(openings.deleteOpeningBalance(user, companyId, opening.id)).rejects.toMatchObject({
      code: "conflict",
    });

    // New historical CSV row inside locked period is blocked
    const historicalCsv = [
      HEADER,
      "2026-03-20,tx-mar-new,CARD_PAYMENT,COMPLETED,Late Row,,Main GBP,GBP,-10.00,-10.00,GBP,-10.00,0.00,GBP,1455.00,",
    ].join("\n");
    const histPrev = await statements.preview(user, companyId, historicalCsv);
    await expect(
      statements.confirm(user, companyId, historicalCsv, histPrev.fileHash),
    ).rejects.toMatchObject({ code: "conflict" });

    // 5) Explicitly ALLOWED while locked up to 2026-03-31:
    // 5a) Rolling bank CSV with already-imported March duplicates + new April row succeeds
    const rollingCsv = [
      HEADER,
      "2026-04-05,tx-apr-exp,CARD_PAYMENT,COMPLETED,April SaaS,,Main GBP,GBP,-50.00,-50.00,GBP,-50.00,0.00,GBP,1415.00,",
      ...marchRows,
    ].join("\n");
    const rollPrev = await statements.preview(user, companyId, rollingCsv);
    const rollResult = await statements.confirm(user, companyId, rollingCsv, rollPrev.fileHash);
    expect(rollResult).toEqual({ importedCount: 1, duplicateCount: 3 });

    // 5b) Approving the open-period April expense succeeds
    const aprTx = (await statements.listTransactions(user, companyId)).find(
      (r) => r.transactionId === "tx-apr-exp",
    );
    if (!aprTx) throw new Error("Missing April transaction");
    await expenses.recordExpense(user, companyId, {
      transactionId: aprTx.id,
      evidenceHash: aprTx.evidenceHash,
      category: cat1.id,
      categoryName: cat1.name,
      expenseDescription: "April SaaS",
    });

    // 5c) Issuing a credit note dated in an OPEN period (2026-04-05) against a LOCKED invoice succeeds
    const credited = await invoices.issueCreditNote(user, companyId, invMar.id, invMar.version, {
      issueDate: "2026-04-05",
      reason: "Post-close adjustment in Q2",
    });
    expect(credited.creditNote?.number).toBe("CN-001");

    // 5d) Attaching a supporting receipt PDF to a locked March transaction succeeds
    const uploaded = await receipts.uploadReceipt(
      user,
      companyId,
      new File([minimalPdf()], "cloud-host-march.pdf", { type: "application/pdf" }),
    );
    await receipts.setReceiptLink(user, companyId, uploaded.id, null, txExp.id);

    // 6) Moving lock date earlier or unlocking requires a reason and records immutable history
    await expect(
      locks.updateLockDate(user, companyId, { lockDate: "2026-02-28" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(locks.updateLockDate(user, companyId, { lockDate: null })).rejects.toMatchObject({
      code: "validation",
    });

    const unlocked = await locks.updateLockDate(user, companyId, {
      lockDate: null,
      reason: "Accountant requested Q1 adjustment",
    });
    expect(unlocked.lockDate).toBeNull();
    expect(unlocked.history).toHaveLength(2);
    expect(unlocked.history[0]).toMatchObject({
      previousLockDate: "2026-03-31",
      newLockDate: null,
      reason: "Accountant requested Q1 adjustment",
      changedByName: "Founder",
    });

    // History table is strictly immutable in Postgres
    await expect(
      database.query(
        "UPDATE company_period_lock_event SET reason = 'edited' WHERE company_id = $1",
        [companyId],
      ),
    ).rejects.toThrow(/immutable/i);

    // Reopened March transaction can now be approved
    await expenses.recordExpense(user, companyId, {
      transactionId: txPending.id,
      evidenceHash: txPending.evidenceHash,
      category: cat2.id,
      categoryName: cat2.name,
      expenseDescription: "Coffee after unlock",
    });
  });
});
