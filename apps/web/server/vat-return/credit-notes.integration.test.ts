import { randomUUID } from "node:crypto";
import type { InvoiceTerms } from "@ambial/core/invoices";
import { ukVatRates } from "@ambial/countries/gb";
import { strFromU8, unzipSync } from "fflate";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { toInvoiceLineTax } from "../../lib/vat";
import { migrate } from "../../scripts/migrate.mjs";
import { balanceSheetStore } from "../balance-sheet/store";
import { categoryStore } from "../categories/store";
import { companyStore } from "../company-store";
import { accountantPackStore } from "../export/accountant-pack";
import { statementStore } from "../imports/statement-store";
import { invoiceStore } from "../invoice-store";
import { paymentStore } from "../payments/store";
import { reportingStore } from "../reporting/store";
import { vatReturnStore } from "./store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const gbProfile = { countryCode: "GB", businessType: "uk-ltd" } as const;

const ukSeller = {
  name: "Northbridge Studio Ltd",
  email: "accounts@northbridge.test",
  addressLine1: "10 High Street",
  addressLine2: "",
  city: "London",
  postalCode: "SW1A 1AA",
  country: "United Kingdom",
  vatNumber: "GB364698938",
};

const ukBuyer = {
  id: "buyer-uk",
  name: "Acme Client Ltd",
  email: "ap@acme.test",
  addressLine1: "20 Client Lane",
  addressLine2: "",
  city: "Manchester",
  postalCode: "M1 1AE",
  country: "United Kingdom",
};

const HEADER =
  "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate";

describe.skipIf(!databaseUrl)("VAT Credit Notes end-to-end", () => {
  const schema = `credit_note_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const companies = companyStore(database);
  const settings = categoryStore(database);
  const invoices = invoiceStore(database);
  const statements = statementStore(database);
  const payments = paymentStore(database);
  const reporting = reportingStore(database);
  const sheets = balanceSheetStore(database);
  const vatReturns = vatReturnStore(database);
  const packs = accountantPackStore(database);

  const user = randomUUID();
  const outsider = randomUUID();
  let companyId: string;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $5, $6, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [
        user,
        "Founder",
        "cn-founder@example.test",
        outsider,
        "Outsider",
        "cn-outsider@example.test",
      ],
    );
    companyId = (await companies.createCompany(user, "Northbridge Studio Ltd", gbProfile)).id;
    await settings.saveCompanySettings(user, companyId, {
      vatSettings: { registered: true, effectiveFrom: "2026-04-01" },
      seller: ukSeller,
    });
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  function vatInvoiceTerms(issueDate: string, rate: string, description: string): InvoiceTerms {
    return {
      customer: ukBuyer.name,
      buyer: ukBuyer,
      seller: ukSeller,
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
              rate,
              tax: toInvoiceLineTax(ukVatRates.standard20),
            },
          ],
        },
      ],
    };
  }

  it("issues immutable sequential VAT credit notes across quarters and reconciles P&L, Balance Sheet, HMRC Boxes 1-9 and Accountant Pack", async () => {
    // 1) Issue INV-001 (£1,000 net + £200 VAT = £1,200 gross) on 2026-04-10 (unpaid)
    const draft1 = await invoices.createDraft(
      user,
      companyId,
      vatInvoiceTerms("2026-04-10", "1000.00", "April sprint"),
    );
    // Reject credit note on a draft
    await expect(
      invoices.issueCreditNote(user, companyId, draft1.id, draft1.version, {
        issueDate: "2026-04-12",
        reason: "Too early",
      }),
    ).rejects.toMatchObject({ code: "validation" });

    const inv1 = await invoices.issue(user, companyId, draft1.id, draft1.version, draft1.invoice);

    // 2) Issue INV-002 (£500 net + £100 VAT = £600 gross) on 2026-04-15 and match payment
    const draft2 = await invoices.createDraft(
      user,
      companyId,
      vatInvoiceTerms("2026-04-15", "500.00", "Advisory retainer"),
    );
    const inv2 = await invoices.issue(user, companyId, draft2.id, draft2.version, draft2.invoice);

    const csv = [
      HEADER,
      `2026-04-16,tx-pay-2,TOPUP,COMPLETED,Acme Client Ltd,INV-002,Main GBP,GBP,600.00,600.00,GBP,600.00,0.00,GBP,600.00,`,
    ].join("\n");
    const preview = await statements.preview(user, companyId, csv);
    await statements.confirm(user, companyId, csv, preview.fileHash);
    const txPay2 = (await statements.listTransactions(user, companyId)).find(
      (r) => r.transactionId === "tx-pay-2",
    );
    if (!txPay2) throw new Error("Missing tx-pay-2");
    await payments.matchPayment(user, companyId, {
      approvalId: randomUUID(),
      transactionId: txPay2.id,
      evidenceHash: txPay2.evidenceHash,
      invoiceId: inv2.id,
      invoiceVersion: inv2.version,
    });

    // Validation & access guards on INV-001
    await expect(
      invoices.issueCreditNote(outsider, companyId, inv1.id, inv1.version, {
        issueDate: "2026-04-20",
        reason: "Unauthorized",
      }),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      invoices.issueCreditNote(user, companyId, inv1.id, inv1.version, {
        issueDate: "2026-04-09",
        reason: "Before invoice date",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      invoices.issueCreditNote(user, companyId, inv1.id, inv1.version - 1, {
        issueDate: "2026-04-20",
        reason: "Stale version",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // 3) Issue CN-001 against unpaid INV-001 in Q1 (2026-04-20)
    const credited1 = await invoices.issueCreditNote(user, companyId, inv1.id, inv1.version, {
      issueDate: "2026-04-20",
      reason: "Cancelled engagement",
    });
    expect(credited1.creditNote).toMatchObject({
      number: "CN-001",
      issueDate: "2026-04-20",
      reason: "Cancelled engagement",
      issuedByName: "Founder",
    });
    const cn1Token = credited1.creditNote?.shareToken ?? "";
    const publicCn1 = await invoices.getPublicCreditNote(cn1Token);
    expect(publicCn1).toMatchObject({
      number: "CN-001",
      originalInvoiceNumber: "INV-001",
      originalIssueDate: "2026-04-10",
      issueDate: "2026-04-20",
      reason: "Cancelled engagement",
    });

    // Cannot double-credit, cannot void a credited invoice, cannot mutate credit note in DB
    await expect(
      invoices.issueCreditNote(user, companyId, inv1.id, inv1.version, {
        issueDate: "2026-04-21",
        reason: "Duplicate credit",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      invoices.voidInvoice(user, companyId, inv1.id, inv1.version, "Try void after credit"),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      database.query("UPDATE invoice_credit_note SET reason = 'tampered' WHERE company_id = $1", [
        companyId,
      ]),
    ).rejects.toThrow(/immutable/i);

    // 4) Issue CN-002 against PAID INV-002 in Q2 (2026-07-10)
    const credited2 = await invoices.issueCreditNote(user, companyId, inv2.id, inv2.version, {
      issueDate: "2026-07-10",
      reason: "Service refund agreed",
    });
    expect(credited2.creditNote?.number).toBe("CN-002");

    // 5) Q1 VAT Return (Apr-Jun): INV-001 (+1000/+200) + CN-001 (-1000/-200) + INV-002 (+500/+100)
    const q1Vat = await vatReturns.loadUkVatReturn(user, companyId, {
      from: "2026-04-01",
      to: "2026-06-30",
    });
    expect(q1Vat.boxes.box1VatDueSales.minorUnits).toBe("10000");
    expect(q1Vat.boxes.box5NetVatDue.minorUnits).toBe("10000");
    expect(q1Vat.direction).toBe("payable");
    expect(q1Vat.boxes.box6TotalValueSalesExVat).toBe("500");

    // 6) Q2 VAT Return (Jul-Sep): CN-002 (-500/-100) -> Box 1 = -£100, Box 5 = £100 reclaimable, Box 6 = -£500
    const q2Vat = await vatReturns.loadUkVatReturn(user, companyId, {
      from: "2026-07-01",
      to: "2026-09-30",
    });
    expect(q2Vat.boxes.box1VatDueSales.minorUnits).toBe("-10000");
    expect(q2Vat.boxes.box5NetVatDue.minorUnits).toBe("10000");
    expect(q2Vat.direction).toBe("reclaimable");
    expect(q2Vat.boxes.box6TotalValueSalesExVat).toBe("-500");
    expect(q2Vat.entries).toHaveLength(1);
    expect(q2Vat.entries[0]).toMatchObject({
      sourceKind: "credit-note",
      label: "CN-002",
      netGbp: { currency: "GBP", minorUnits: "-50000" },
      vatGbp: { currency: "GBP", minorUnits: "-10000" },
    });

    // 7) P&L per quarter: Q1 net sales = £500, Q2 net sales = -£500
    const q1Pnl = await reporting.loadProfitAndLoss(user, companyId, {
      from: "2026-04-01",
      to: "2026-06-30",
    });
    expect(q1Pnl.performance[0]?.income.minorUnits).toBe("50000");
    const q2Pnl = await reporting.loadProfitAndLoss(user, companyId, {
      from: "2026-07-01",
      to: "2026-09-30",
    });
    expect(q2Pnl.performance[0]?.income.minorUnits).toBe("-50000");

    // 8) Balance Sheet as at 2026-07-31: Cash £600 === Customer credits owed £600; VAT £0; Earnings £0
    const sheet = await sheets.loadBalanceSheet(user, companyId, "2026-07-31");
    expect(sheet.issues).toEqual([]);
    const byAccount = Object.fromEntries(sheet.lines.map((l) => [l.account, l.amount.minorUnits]));
    expect(byAccount).toEqual({
      cash: "60000",
      "customer-credits": "60000",
      "tax-payable": "0",
      earnings: "0",
    });

    // 9) Accountant Pack includes CN-001/CN-002 in invoices.csv and Customer credits owed in balance-sheet.csv
    const pack = await packs.exportAccountantPack(user, companyId, {
      from: "2026-04-01",
      to: "2026-09-30",
    });
    const entries = unzipSync(pack.bytes);
    const invEntry = entries["invoices.csv"];
    const bsEntry = entries["balance-sheet.csv"];
    if (!invEntry || !bsEntry) throw new Error("Expected invoices.csv and balance-sheet.csv");
    const invCsv = strFromU8(invEntry);
    expect(invCsv).toContain("CN-001");
    expect(invCsv).toContain("CN-002");
    expect(invCsv).toContain("-1200.00");
    expect(invCsv).toContain("-600.00");
    expect(strFromU8(bsEntry)).toContain("Customer credits owed");

    // 10) Unpaid invoice for a different customer does not net against Acme's customer-credits liability
    const draft3 = await invoices.createDraft(user, companyId, {
      ...vatInvoiceTerms("2026-08-05", "200.00", "August audit"),
      customer: "Beta Client Ltd",
      buyer: { ...ukBuyer, id: "buyer-beta", name: "Beta Client Ltd" },
    });
    await invoices.issue(user, companyId, draft3.id, draft3.version, draft3.invoice);
    const sheetWithBeta = await sheets.loadBalanceSheet(user, companyId, "2026-08-31");
    expect(sheetWithBeta.issues).toEqual([]);
    expect(
      Object.fromEntries(sheetWithBeta.lines.map((l) => [l.account, l.amount.minorUnits])),
    ).toEqual({
      cash: "60000",
      receivables: "24000",
      "customer-credits": "60000",
      "tax-payable": "4000",
      earnings: "20000",
    });
  });
});
