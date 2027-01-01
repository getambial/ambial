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
import { stripePayoutStore } from "../stripe-payouts/store";
import { bankTreatmentStore } from "../treatments/store";
import { periodLockStore } from "./store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const gbLtd = { countryCode: "GB", businessType: "uk-ltd" } as const;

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
  const stripePayouts = stripePayoutStore(database);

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
      approvalId: randomUUID(),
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
      operationId: randomUUID(),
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
        approvalId: randomUUID(),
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
            approvalGeneration: 1,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      treatments.reverseExpense(user, companyId, {
        transactionId: txExp.id,
        evidenceHash: txExp.evidenceHash,
        approvalGeneration: 1,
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
        approvalId: randomUUID(),
        transactionId: txIn.id,
        evidenceHash: txIn.evidenceHash,
        invoiceId: invMar.id,
        invoiceVersion: invMar.version,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      loans.recordDirectorLoans(user, companyId, [
        { transactionId: txIn.id, evidenceHash: txIn.evidenceHash, approvalId: randomUUID() },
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
        expectedId: opening.id,
        expectedRevision: opening.revision,
        operationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      openings.deleteOpeningBalance(user, companyId, opening.id, opening.revision),
    ).rejects.toMatchObject({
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
      approvalId: randomUUID(),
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
      approvalId: randomUUID(),
      transactionId: txPending.id,
      evidenceHash: txPending.evidenceHash,
      category: cat2.id,
      categoryName: cat2.name,
      expenseDescription: "Coffee after unlock",
    });
  });

  it("blocks reversals, Stripe payouts, director-loan repayments, director-loan openings, mixed batches and locked generic CSV rows, while allowing duplicate generic CSVs and idempotent retries", async () => {
    const c2 = (await companies.createCompany(user, "Lock Reversals Ltd", gbLtd)).id;
    await settings.saveCompanySettings(user, c2, {
      vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
      seller,
    });
    const cats = (await settings.loadCategories(user, c2)).items.filter((c) => !c.archived);
    const cat = cats[0];
    if (!cat) throw new Error("Expected default category");

    // Seed March + April Revolut transactions (newest-first)
    const revCsv = [
      HEADER,
      "2026-04-04,r-apr-exp,CARD_PAYMENT,COMPLETED,April Tool,,Main GBP,GBP,-25.00,-25.00,GBP,-25.00,0.00,GBP,1575.00,",
      "2026-03-22,r-mar-exp-open,CARD_PAYMENT,COMPLETED,March Unapproved,,Main GBP,GBP,-10.00,-10.00,GBP,-10.00,0.00,GBP,1600.00,",
      "2026-03-20,r-mar-stripe-open,TOPUP,COMPLETED,Stripe Payout 2,po_mar_2,Main GBP,GBP,80.00,80.00,GBP,80.00,0.00,GBP,1610.00,",
      "2026-03-19,r-mar-repay-open,TRANSFER,COMPLETED,Director Repay 2,,Main GBP,GBP,-50.00,-50.00,GBP,-50.00,0.00,GBP,1530.00,",
      "2026-03-18,r-mar-repay,TRANSFER,COMPLETED,Director Repay 1,,Main GBP,GBP,-100.00,-100.00,GBP,-100.00,0.00,GBP,1580.00,",
      "2026-03-15,r-mar-loan,TOPUP,COMPLETED,Founder Personal,,Main GBP,GBP,500.00,500.00,GBP,500.00,0.00,GBP,1680.00,",
      "2026-03-14,r-mar-treat,TOPUP,COMPLETED,Interest Income,,Main GBP,GBP,30.00,30.00,GBP,30.00,0.00,GBP,1180.00,",
      "2026-03-12,r-mar-stripe,TOPUP,COMPLETED,Stripe Payout 1,po_mar_1,Main GBP,GBP,98.30,98.30,GBP,98.30,0.00,GBP,1150.00,",
      "2026-03-10,r-mar-pay,TOPUP,COMPLETED,Client Co Ltd,INV-001,Main GBP,GBP,600.00,600.00,GBP,600.00,0.00,GBP,1051.70,",
    ].join("\n");
    const revPrev = await statements.preview(user, c2, revCsv);
    await statements.confirm(user, c2, revCsv, revPrev.fileHash);

    // Import generic CSV (Starling) with one March row before locking
    const genericMapping = {
      accountName: "Starling GBP",
      currency: "GBP" as const,
      dateColumn: "Date",
      dateFormat: "uk" as const,
      descriptionColumn: "Counter Party",
      referenceColumn: "Reference",
      amountMode: "signed" as const,
      amountColumn: "Amount (GBP)",
      balanceColumn: "Balance (GBP)",
    };
    const starlingMar = [
      "Date,Counter Party,Reference,Amount (GBP),Balance (GBP)",
      "15/03/2026,Office Supplies,, -12.00,988.00",
    ].join("\n");
    const gPrev1 = await statements.previewGenericCsv(user, c2, starlingMar, genericMapping);
    await statements.confirmGenericCsv(user, c2, starlingMar, genericMapping, gPrev1.fileHash);

    // Import two Stripe payout batches (one matched before lock, one left unmatched)
    const stripeHeaders =
      "automatic_payout_id,automatic_payout_effective_at,balance_transaction_id,created,reporting_category,currency,gross,fee,net,description";
    const stripeCsv = [
      stripeHeaders,
      "po_mar_1,2026-03-12 00:00:00,txn_1,2026-03-10 10:00:00,charge,gbp,100.00,1.70,98.30,Plan 1",
      "po_mar_2,2026-03-20 00:00:00,txn_2,2026-03-18 10:00:00,charge,gbp,81.50,1.50,80.00,Plan 2",
    ].join("\r\n");
    const sPrev = await stripePayouts.previewPayouts(user, c2, stripeCsv);
    await stripePayouts.confirmPayouts(user, c2, stripeCsv, sPrev.fileHash);
    const batches = await stripePayouts.listPayoutBatches(user, c2);
    const batch1 = batches.find((b) => b.payoutId === "po_mar_1");
    const batch2 = batches.find((b) => b.payoutId === "po_mar_2");
    if (!batch1 || !batch2) throw new Error("Expected Stripe batches");

    const txs = await statements.listTransactions(user, c2);
    const byId = (ext: string) => {
      const found = txs.find((t) => t.transactionId === ext);
      if (!found) throw new Error(`Missing transaction ${ext}`);
      return found;
    };
    const txPay = byId("r-mar-pay");
    const txStripe = byId("r-mar-stripe");
    const txStripeOpen = byId("r-mar-stripe-open");
    const txTreat = byId("r-mar-treat");
    const txLoan = byId("r-mar-loan");
    const txRepay = byId("r-mar-repay");
    const txRepayOpen = byId("r-mar-repay-open");
    const txMarExpOpen = byId("r-mar-exp-open");
    const txAprExp = byId("r-apr-exp");

    // Issue invoice and match March payment, Stripe payout, treatment, director loan advance & repayment
    const draft = await invoices.createDraft(user, c2, invoiceTerms("2026-03-05", "March work"));
    const inv = await invoices.issue(user, c2, draft.id, draft.version, draft.invoice);
    await payments.matchPayment(user, c2, {
      approvalId: randomUUID(),
      transactionId: txPay.id,
      evidenceHash: txPay.evidenceHash,
      invoiceId: inv.id,
      invoiceVersion: inv.version,
    });
    await stripePayouts.matchPayout(user, c2, {
      approvalId: randomUUID(),
      transactionId: txStripe.id,
      evidenceHash: txStripe.evidenceHash,
      batchId: batch1.id,
    });
    const treatmentApprovalId = randomUUID();
    const recordedTreatment = await treatments.recordTreatment(user, c2, {
      approvalId: treatmentApprovalId,
      transactionId: txTreat.id,
      evidenceHash: txTreat.evidenceHash,
      kind: "other-income",
      note: "Bank interest",
    });
    await loans.recordDirectorLoan(user, c2, {
      transactionId: txLoan.id,
      evidenceHash: txLoan.evidenceHash,
      approvalId: randomUUID(),
    });
    const repayPreview = await loans.previewDirectorLoanRepayment(user, c2, {
      transactionId: txRepay.id,
      evidenceHash: txRepay.evidenceHash,
    });
    await loans.recordDirectorLoanRepayment(user, c2, {
      transactionId: txRepay.id,
      evidenceHash: txRepay.evidenceHash,
      expectedBefore: repayPreview.before,
      partyId: repayPreview.partyId,
      previewToken: repayPreview.previewToken,
    });
    const refreshedLoanRows = await statements.listTransactions(user, c2);
    const txLoanRecordId = refreshedLoanRows.find((t) => t.id === txLoan.id)?.directorLoanId ?? "";
    const txRepayRecordId =
      refreshedLoanRows.find((t) => t.id === txRepay.id)?.directorLoanRepaymentId ?? "";
    const dlOpening = await openings.saveOpeningBalance(user, c2, {
      accountKind: "director-loan",
      currency: "GBP",
      amount: "250.00",
      asOfDate: "2026-03-01",
      operationId: randomUUID(),
    });

    const refreshedStripeTx = (await statements.listTransactions(user, c2)).find(
      (t) => t.id === txStripe.id,
    );
    const stripeMatchId = refreshedStripeTx?.matchedStripePayout?.matchId;
    if (!stripeMatchId) throw new Error("Expected active Stripe matchId");

    const txPayMatchId =
      refreshedLoanRows.find((t) => t.id === txPay.id)?.matchedInvoice?.matchId ?? "";

    // Lock books up to 2026-03-31
    await locks.updateLockDate(user, c2, { lockDate: "2026-03-31" });

    // All locked reversals & classifications fail with conflict
    await expect(
      payments.reversePaymentMatch(user, c2, {
        transactionId: txPay.id,
        evidenceHash: txPay.evidenceHash,
        matchId: txPayMatchId,
        reason: "Locked payment reversal",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      stripePayouts.reversePayoutMatch(user, c2, {
        matchId: stripeMatchId,
        transactionId: txStripe.id,
        evidenceHash: txStripe.evidenceHash,
        reason: "Locked Stripe reversal",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      stripePayouts.matchPayout(user, c2, {
        approvalId: randomUUID(),
        transactionId: txStripeOpen.id,
        evidenceHash: txStripeOpen.evidenceHash,
        batchId: batch2.id,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      treatments.reverseTreatment(user, c2, {
        treatmentId: recordedTreatment.id,
        transactionId: txTreat.id,
        evidenceHash: txTreat.evidenceHash,
        reason: "Locked treatment reversal",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      loans.reverseDirectorLoanAdvance(user, c2, {
        transactionId: txLoan.id,
        evidenceHash: txLoan.evidenceHash,
        recordId: txLoanRecordId,
        reason: "Locked advance reversal",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      loans.reverseDirectorLoanRepayment(user, c2, {
        transactionId: txRepay.id,
        evidenceHash: txRepay.evidenceHash,
        recordId: txRepayRecordId,
        reason: "Locked repayment reversal",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    const repayOpenPreview = await loans.previewDirectorLoanRepayment(user, c2, {
      transactionId: txRepayOpen.id,
      evidenceHash: txRepayOpen.evidenceHash,
    });
    await expect(
      loans.recordDirectorLoanRepayment(user, c2, {
        transactionId: txRepayOpen.id,
        evidenceHash: txRepayOpen.evidenceHash,
        expectedBefore: repayOpenPreview.before,
        partyId: repayOpenPreview.partyId,
        previewToken: repayOpenPreview.previewToken,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Director-loan opening balance guards: create locked, overwrite locked with open date, delete locked
    await expect(
      openings.saveOpeningBalance(user, c2, {
        accountKind: "director-loan",
        currency: "EUR",
        amount: "100.00",
        asOfDate: "2026-03-15",
        operationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      openings.saveOpeningBalance(user, c2, {
        accountKind: "director-loan",
        currency: "GBP",
        amount: "300.00",
        asOfDate: "2026-04-05",
        expectedId: dlOpening.id,
        expectedRevision: dlOpening.revision,
        operationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      openings.deleteOpeningBalance(user, c2, dlOpening.id, dlOpening.revision),
    ).rejects.toMatchObject({
      code: "conflict",
    });

    // Mixed open+locked batch expenses.recordExpenses rolls back atomically (open April tx stays unclassified)
    await expect(
      expenses.recordExpenses(user, c2, {
        approvalId: randomUUID(),
        category: cat.id,
        categoryName: cat.name,
        expenseDescription: "Mixed batch",
        transactions: [
          { transactionId: txAprExp.id, evidenceHash: txAprExp.evidenceHash },
          { transactionId: txMarExpOpen.id, evidenceHash: txMarExpOpen.evidenceHash },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    const aprAfterRollback = (await statements.listTransactions(user, c2)).find(
      (t) => t.id === txAprExp.id,
    );
    expect(aprAfterRollback?.expenseCategory).toBeNull();

    // Generic CSV: new locked row is blocked, while rolling re-import skipping March duplicate + adding April row succeeds
    const starlingBlocked = [
      "Date,Counter Party,Reference,Amount (GBP),Balance (GBP)",
      "20/03/2026,Late March Fee,,-5.00,983.00",
    ].join("\n");
    const gPrevBlocked = await statements.previewGenericCsv(
      user,
      c2,
      starlingBlocked,
      genericMapping,
    );
    await expect(
      statements.confirmGenericCsv(
        user,
        c2,
        starlingBlocked,
        genericMapping,
        gPrevBlocked.fileHash,
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    const starlingRolling = [
      "Date,Counter Party,Reference,Amount (GBP),Balance (GBP)",
      "15/03/2026,Office Supplies,, -12.00,988.00",
      "04/04/2026,April Host,,-30.00,958.00",
    ].join("\n");
    const gPrevRoll = await statements.previewGenericCsv(user, c2, starlingRolling, genericMapping);
    const gResult = await statements.confirmGenericCsv(
      user,
      c2,
      starlingRolling,
      genericMapping,
      gPrevRoll.fileHash,
    );
    expect(gResult).toEqual({ importedCount: 1, duplicateCount: 1 });

    // Idempotent retry of an already-recorded locked treatment succeeds without conflict
    const retried = await treatments.recordTreatment(user, c2, {
      approvalId: treatmentApprovalId,
      transactionId: txTreat.id,
      evidenceHash: txTreat.evidenceHash,
      kind: "other-income",
      note: "Bank interest",
    });
    expect(retried.id).toBe(recordedTreatment.id);
  });

  it("enforces VAT settings lock rules, forward/earlier lock transitions, note length and DELETE immutability", async () => {
    const c3 = (await companies.createCompany(user, "Lock VAT Rules Ltd", gbLtd)).id;

    // Lock up to 2026-03-31 while unregistered for VAT
    await locks.updateLockDate(user, c3, { lockDate: "2026-03-31" });

    // Forward lock move (2026-03-31 -> 2026-04-15) needs no reason
    const movedForward = await locks.updateLockDate(user, c3, { lockDate: "2026-04-15" });
    expect(movedForward.lockDate).toBe("2026-04-15");

    // Moving earlier requires non-whitespace reason; note > 500 chars is rejected
    await expect(
      locks.updateLockDate(user, c3, { lockDate: "2026-03-31", reason: "   " }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      locks.updateLockDate(user, c3, { lockDate: "2026-05-01", reason: "x".repeat(501) }),
    ).rejects.toMatchObject({ code: "validation" });

    const movedEarlier = await locks.updateLockDate(user, c3, {
      lockDate: "2026-03-31",
      reason: "Reopen April",
    });
    expect(movedEarlier.lockDate).toBe("2026-03-31");

    // DELETE on lock history is blocked by Postgres immutability trigger
    await expect(
      database.query("DELETE FROM company_period_lock_event WHERE company_id = $1", [c3]),
    ).rejects.toThrow(/immutable/i);

    // Enabling VAT with effectiveFrom inside locked period is blocked
    await expect(
      settings.saveCompanySettings(user, c3, {
        vatSettings: { registered: true, effectiveFrom: "2026-03-31" },
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Enabling VAT starting in an OPEN period (> 2026-03-31) succeeds
    await settings.saveCompanySettings(user, c3, {
      vatSettings: { registered: true, effectiveFrom: "2026-04-01" },
    });

    // Updating non-VAT seller profile while locked still succeeds
    await settings.saveCompanySettings(user, c3, { seller });

    // Lock through 2026-04-30, then turning VAT off or shifting effectiveFrom is blocked
    await locks.updateLockDate(user, c3, { lockDate: "2026-04-30" });
    await expect(
      settings.saveCompanySettings(user, c3, {
        vatSettings: { registered: false, effectiveFrom: null },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      settings.saveCompanySettings(user, c3, {
        vatSettings: { registered: true, effectiveFrom: "2026-05-01" },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("handles loadReadiness edge cases for VAT registration dates, credited invoices, credit notes and post-cutoff items", async () => {
    const c4 = (await companies.createCompany(user, "Readiness Edge Ltd", gbLtd)).id;
    await settings.saveCompanySettings(user, c4, { seller });

    // Seed an unrated issued invoice + credit note on 2026-03-20, plus an open April draft & expense
    const draftNoVat = await invoices.createDraft(
      user,
      c4,
      invoiceTerms("2026-03-20", "Unrated March invoice", false),
    );
    const invNoVat = await invoices.issue(
      user,
      c4,
      draftNoVat.id,
      draftNoVat.version,
      draftNoVat.invoice,
    );
    await invoices.issueCreditNote(user, c4, invNoVat.id, invNoVat.version, {
      issueDate: "2026-03-22",
      reason: "Full credit in same VAT quarter",
    });
    await invoices.createDraft(user, c4, invoiceTerms("2026-04-10", "April draft", false));

    // Unregistered for VAT -> unratedVatItems is 0, April draft ignored for 2026-03-31
    const unreg = await locks.loadReadiness(user, c4, "2026-03-31");
    expect(unreg).toMatchObject({
      pendingBankTransactions: 0,
      draftInvoices: 0,
      unratedVatItems: 0,
      totalWarnings: 0,
    });

    // Register for VAT effective 2026-03-15
    await settings.saveCompanySettings(user, c4, {
      vatSettings: { registered: true, effectiveFrom: "2026-03-15" },
    });

    // Cutoff before vat_effective_from -> unratedVatItems is 0
    const beforeVat = await locks.loadReadiness(user, c4, "2026-03-10");
    expect(beforeVat.unratedVatItems).toBe(0);

    // Cutoff 2026-03-31 counts BOTH the unrated credited invoice (2026-03-20) and its unrated credit note (2026-03-22)
    const afterVat = await locks.loadReadiness(user, c4, "2026-03-31");
    expect(afterVat).toMatchObject({
      pendingBankTransactions: 0,
      draftInvoices: 0,
      unratedVatItems: 2,
      totalWarnings: 2,
    });
  });

  it("avoids PostgreSQL deadlocks under concurrent opening-balance and lock-date updates", async () => {
    const c5 = (await companies.createCompany(user, "Lock Concurrency Ltd", gbLtd)).id;
    const deadlockCodes: string[] = [];

    for (let round = 0; round < 5; round++) {
      const existingBalances = (await openings.loadOpeningBalances(user, c5)).balances;
      const existingDl = existingBalances.find((b) => b.accountKind === "director-loan");
      const opening = await openings.saveOpeningBalance(user, c5, {
        accountKind: "director-loan",
        currency: "GBP",
        amount: `${100 + round}.00`,
        asOfDate: "2026-03-01",
        expectedId: existingDl?.id ?? null,
        expectedRevision: existingDl?.revision ?? null,
        operationId: randomUUID(),
      });

      const ops = [
        openings.saveOpeningBalance(user, c5, {
          accountKind: "director-loan",
          currency: "GBP",
          amount: `${200 + round}.00`,
          asOfDate: "2026-03-02",
          expectedId: opening.id,
          expectedRevision: opening.revision,
          operationId: randomUUID(),
        }),
        openings.deleteOpeningBalance(user, c5, opening.id, opening.revision),
        locks.updateLockDate(user, c5, { lockDate: "2026-03-31" }),
      ];

      const settled = await Promise.allSettled(ops);
      for (const result of settled) {
        if (result.status === "rejected") {
          const code = (result.reason as { code?: string } | null)?.code;
          if (code === "40P01") deadlockCodes.push(code);
        }
      }

      await locks.updateLockDate(user, c5, {
        lockDate: null,
        reason: `Reset concurrency round ${round}`,
      });
    }

    expect(deadlockCodes).toEqual([]);
  });
});
