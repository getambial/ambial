import { randomUUID } from "node:crypto";
import { invoiceTotals, type InvoiceTerms } from "@ambial/core/invoices";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../scripts/migrate.mjs";
import { companyStore } from "./company-store";
import { statementStore } from "./imports/statement-store";
import { paymentStore } from "./payments/store";
import { invoiceStore } from "./invoice-store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const terms: InvoiceTerms = {
  customer: "Synthetic customer",
  buyer: {
    id: "customer-one",
    name: "Synthetic customer",
    addressLine1: "1 Example Road",
    addressLine2: "",
    city: "London",
    postalCode: "E1 1AA",
    country: "UK",
    email: "customer@example.test",
  },
  seller: {
    name: "Synthetic seller",
    addressLine1: "2 Example Road",
    addressLine2: "",
    city: "London",
    postalCode: "E1 1AB",
    country: "UK",
    email: "seller@example.test",
  },
  description: "Consulting",
  amount: "0.00",
  currency: "EUR",
  issueDate: "2026-12-03",
  dueDate: "2026-12-17",
  sections: [
    {
      id: "services",
      title: "Services",
      lines: [
        { id: "line", description: "Consulting", quantity: "1.5", unit: "hours", rate: "123.45" },
      ],
    },
  ],
};

describe.skipIf(!databaseUrl)("Persistent company invoices", () => {
  const schema = `invoice_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const store = invoiceStore(database);
  const user = randomUUID();
  const outsider = randomUUID();
  let companyId: string;
  let otherCompanyId: string;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $2, $5, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [user, "Synthetic founder", "first@example.test", outsider, "other@example.test"],
    );
    const companies = companyStore(database);
    companyId = (await companies.createCompany(user, "First company")).id;
    otherCompanyId = (await companies.createCompany(user, "Second company")).id;
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("starts empty and stores drafts and address books per company", async () => {
    expect(await store.loadEditorDefaults(user, companyId)).toEqual({
      customers: [],
      seller: null,
    });
    expect(await store.loadSeller(user, companyId)).toBeNull();
    const draft = await store.createDraft(user, companyId, terms);
    expect(draft.invoice.amount).toBe("185.18");
    expect(draft.number).toBeNull();
    if (!terms.buyer || !terms.seller) throw new Error("Missing fixture parties.");
    await store.saveCustomer(user, companyId, terms.buyer);
    await store.saveSeller(user, companyId, terms.seller);
    const defaults = await store.loadEditorDefaults(user, companyId);
    const summaries = await store.listInvoices(user, companyId);
    expect(summaries).toEqual([
      {
        id: draft.id,
        number: null,
        invoice: {
          customer: terms.customer,
          description: terms.description,
          amount: "185.18",
          currency: "EUR",
          issueDate: terms.issueDate,
          dueDate: terms.dueDate,
        },
      },
    ]);
    expect(await store.loadInvoice(user, companyId, draft.id)).toEqual(draft);
    expect(await store.loadInvoice(user, otherCompanyId, draft.id)).toBeNull();
    await expect(store.loadInvoice(outsider, companyId, draft.id)).rejects.toMatchObject({
      code: "not-found",
    });
    expect(defaults.customers).toEqual([terms.buyer]);
    expect(defaults.seller).toEqual(terms.seller);
    expect(await store.loadSeller(user, companyId)).toEqual(terms.seller);
    expect(await store.loadSeller(user, otherCompanyId)).toBeNull();
    expect(await store.loadEditorDefaults(user, otherCompanyId)).toEqual({
      customers: [],
      seller: null,
    });
  });

  it("settles the private invoice and its statement row without changing sales or the recipient snapshot", async () => {
    const company = (await companyStore(database).createCompany(user, "Receipt reconciliation")).id;
    const draft = await store.createDraft(user, company, terms);
    const issued = await store.issue(user, company, draft.id, draft.version, draft.invoice);
    if (!issued.shareToken) throw new Error("Missing recipient link.");
    const publicBefore = await store.getPublicInvoice(issued.shareToken);
    const period = { from: "2026-12-01", to: "2026-12-31" };
    const sales = [{ currency: "EUR", minorUnits: "18518" }];
    expect(await store.issuedSales(user, company, period)).toEqual(sales);
    const statements = statementStore(database);
    const csv = [
      "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate",
      `2026-12-18,incoming,TOPUP,COMPLETED,Customer receipt,${issued.number},Business EUR,EUR,185.18,185.18,EUR,185.18,0,EUR,185.18,`,
    ].join("\n");
    const preview = await statements.preview(user, company, csv);
    await statements.confirm(user, company, csv, preview.fileHash);
    const [receipt] = await statements.listTransactions(user, company);
    if (!receipt) throw new Error("Missing imported receipt.");
    expect(receipt.paymentEligible).toBe(true);
    await paymentStore(database).matchPayment(user, company, {
      approvalId: randomUUID(),
      transactionId: receipt.id,
      evidenceHash: receipt.evidenceHash,
      invoiceId: issued.id,
      invoiceVersion: issued.version,
    });
    const [summary] = await store.listInvoices(user, company);
    if (!summary) throw new Error("Missing invoice summary.");
    expect(invoiceTotals(summary.invoice, period.to)).toMatchObject({
      issuedIncome: { currency: "EUR", minorUnits: 18518n },
      outstanding: { minorUnits: 0n },
      overdue: { minorUnits: 0n },
      status: "paid",
    });
    const detail = await store.loadInvoice(user, company, draft.id);
    expect(detail?.invoice.payment).toEqual({ lineId: receipt.id, approvedAt: expect.any(String) });
    expect(summary.invoice.payment).toEqual(detail?.invoice.payment);
    expect(await statements.listTransactions(user, company)).toMatchObject([
      {
        id: receipt.id,
        paymentEligible: false,
        matchedInvoice: { id: draft.id, number: issued.number },
      },
    ]);
    expect(await store.issuedSales(user, company, period)).toEqual(sales);
    expect(await store.getPublicInvoice(issued.shareToken)).toEqual(publicBefore);
  });

  it("persists company profile details and freezes the exact reviewed version on issue", async () => {
    if (!terms.seller) throw new Error("Missing fixture seller.");
    const profileCompanyId = (await companyStore(database).createCompany(user, "Profile company"))
      .id;
    const seller = {
      ...terms.seller,
      companyNumber: "12345678",
      vatNumber: "GB123456789",
      logoDataUrl: "data:image/png;base64,iVBORw0KGgo=",
      paymentInstructions: "GBP account 12345678\nEUR IBAN TEST1234",
      paymentTermsDays: 30,
    };
    await store.saveSeller(user, profileCompanyId, seller);
    expect(await store.loadSeller(user, profileCompanyId)).toEqual(seller);
    const draft = await store.createDraft(user, profileCompanyId, { ...terms, seller });
    await expect(
      store.issue(user, profileCompanyId, draft.id, draft.version, {
        ...draft.invoice,
        seller: { ...seller, vatNumber: "GB987654321" },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    const issued = await store.issue(
      user,
      profileCompanyId,
      draft.id,
      draft.version,
      draft.invoice,
    );
    if (!issued.shareToken) throw new Error("Missing issued token.");
    await store.saveSeller(user, profileCompanyId, {
      ...seller,
      logoDataUrl: "",
      paymentInstructions: "Changed account",
    });
    const published = await store.getPublicInvoice(issued.shareToken);
    expect(published?.invoice.seller).toEqual(seller);
    await store.saveSeller(user, profileCompanyId, terms.seller);
  });

  it("keeps draft seller changes separate from current company billing settings", async () => {
    if (!terms.seller) throw new Error("Missing fixture seller.");
    const company = (await companyStore(database).createCompany(user, "Billing snapshots")).id;
    const previousSeller = {
      ...terms.seller,
      paymentInstructions: "Previous bank account",
      paymentTermsDays: 14,
    };
    await store.saveSeller(user, company, previousSeller);
    const oldDraft = await store.createDraft(user, company, { ...terms, seller: previousSeller });
    const currentSeller = {
      ...previousSeller,
      paymentInstructions: "Current bank account",
      paymentTermsDays: 30,
    };
    await store.saveSeller(user, company, currentSeller);
    const draftSeller = { ...previousSeller, name: "Invoice-specific name" };
    const saved = await store.saveDraft(user, company, oldDraft.id, oldDraft.version, {
      ...oldDraft.invoice,
      seller: draftSeller,
    });
    expect(saved.invoice.seller).toEqual(draftSeller);
    const defaults = await store.loadEditorDefaults(user, company);
    expect(defaults.seller).toEqual(currentSeller);
    expect(await store.loadSeller(user, company)).toEqual(currentSeller);
    const nextDraft = await store.createDraft(user, company, {
      ...terms,
      seller: defaults.seller ?? undefined,
    });
    expect(nextDraft.invoice.seller).toEqual(currentSeller);
    const refreshed = await store.saveDraft(user, company, saved.id, saved.version, {
      ...saved.invoice,
      seller: defaults.seller ?? undefined,
    });
    expect(refreshed.invoice.seller).toEqual(currentSeller);
    expect(await store.loadSeller(user, company)).toEqual(currentSeller);
  });

  it("reports issued sales by invoice date and currency within the selected company", async () => {
    const reportCompany = (await companyStore(database).createCompany(user, "Report company")).id;
    const period = { from: "2026-12-01", to: "2026-12-03" };
    for (const options of [{}, { currency: "GBP" as const }, { issueDate: "2026-11-30" }]) {
      const row = await store.createDraft(user, reportCompany, { ...terms, ...options });
      await store.issue(user, reportCompany, row.id, row.version, row.invoice);
    }
    await store.createDraft(user, reportCompany, terms);
    expect(await store.issuedSales(user, reportCompany, period)).toEqual([
      { currency: "EUR", minorUnits: "18518" },
      { currency: "GBP", minorUnits: "18518" },
    ]);
    expect(await store.issuedSales(user, otherCompanyId, period)).toEqual([]);
    await expect(store.issuedSales(outsider, reportCompany, period)).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("retries draft creation without duplicating it or replacing saved content", async () => {
    const id = randomUUID();
    const [first, retry] = await Promise.all([
      store.createDraft(user, companyId, terms, id),
      store.createDraft(user, companyId, terms, id),
    ]);
    expect(first).toEqual(retry);
    await expect(
      store.createDraft(user, companyId, { ...terms, description: "Different draft" }, id),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await store.listInvoices(user, companyId)).filter((row) => row.id === id)).toHaveLength(
      1,
    );
  });

  it("denies a former member even when they retain the invoice ID and version", async () => {
    const company = await companyStore(database).createCompany(user, "Temporary membership");
    const draft = await store.createDraft(user, company.id, terms);
    await database.query("DELETE FROM company_member WHERE company_id = $1 AND user_id = $2", [
      company.id,
      user,
    ]);
    await expect(
      store.saveDraft(user, company.id, draft.id, draft.version, terms),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      store.issue(user, company.id, draft.id, draft.version, draft.invoice),
    ).rejects.toMatchObject({ code: "not-found" });
  });

  it("denies cross-company access and rechecks membership for every operation", async () => {
    const draft = await store.createDraft(user, companyId, terms);
    await expect(store.loadSeller(outsider, companyId)).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(store.loadEditorDefaults(outsider, companyId)).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(store.createDraft(outsider, companyId, terms)).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(
      store.saveDraft(user, otherCompanyId, draft.id, draft.version, terms),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      store.issue(outsider, companyId, draft.id, draft.version, draft.invoice),
    ).rejects.toMatchObject({ code: "not-found" });
    if (!terms.buyer || !terms.seller) throw new Error("Missing fixture parties.");
    await expect(store.saveCustomer(outsider, companyId, terms.buyer)).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(store.saveSeller(outsider, companyId, terms.seller)).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("rejects stale saving and stale issue confirmation without changing the saved draft", async () => {
    const draft = await store.createDraft(user, companyId, terms);
    const saved = await store.saveDraft(user, companyId, draft.id, draft.version, {
      ...draft.invoice,
      description: "Updated consulting",
    });
    await expect(
      store.saveDraft(user, companyId, draft.id, draft.version, terms),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      store.issue(user, companyId, draft.id, draft.version, draft.invoice),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      store.issue(user, companyId, draft.id, saved.version, draft.invoice),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await store.loadInvoice(user, companyId, draft.id))?.invoice).toEqual(saved.invoice);
  });

  it("issues once under concurrent retries and exposes only the frozen public snapshot", async () => {
    const draft = await store.createDraft(user, companyId, terms);
    const [first, retry] = await Promise.all([
      store.issue(user, companyId, draft.id, draft.version, draft.invoice),
      store.issue(user, companyId, draft.id, draft.version, draft.invoice),
    ]);
    expect(first).toEqual(retry);
    expect(first.number).toBe("INV-001");
    expect(first.shareToken).toMatch(/^[a-f0-9]{64}$/);
    expect(first.invoice.issuedAt).toBeTruthy();
    if (!first.shareToken || !terms.buyer) throw new Error("Missing issued fixture.");
    await store.saveCustomer(user, companyId, {
      ...terms.buyer,
      addressLine1: "Changed customer address",
    });
    const publicInvoice = await store.getPublicInvoice(first.shareToken);
    expect(publicInvoice?.invoice.buyer?.addressLine1).toBe("1 Example Road");
    expect(publicInvoice?.number).toBe(first.number);
    expect(await store.getPublicInvoice(draft.id)).toBeNull();
    expect(await store.getPublicInvoice("0".repeat(64))).toBeNull();
    await expect(
      store.saveDraft(user, companyId, first.id, first.version, terms),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("allocates unique consecutive numbers for concurrent invoices and independent company sequences", async () => {
    const drafts = await Promise.all([
      store.createDraft(user, companyId, terms),
      store.createDraft(user, companyId, terms),
    ]);
    const issued = await Promise.all(
      drafts.map((draft) => store.issue(user, companyId, draft.id, draft.version, draft.invoice)),
    );
    expect(issued.map((row) => row.number).sort()).toEqual(["INV-002", "INV-003"]);
    const other = await store.createDraft(user, otherCompanyId, terms);
    expect(
      (await store.issue(user, otherCompanyId, other.id, other.version, other.invoice)).number,
    ).toBe("INV-001");
  });

  it("leaves invalid drafts and issue attempts unrecorded", async () => {
    const before = (await store.listInvoices(user, companyId)).length;
    await expect(
      store.createDraft(user, companyId, { ...terms, description: "" }),
    ).rejects.toMatchObject({ code: "validation" });
    expect(await store.listInvoices(user, companyId)).toHaveLength(before);
    const draft = await store.createDraft(user, companyId, { ...terms, buyer: undefined });
    await expect(
      store.issue(user, companyId, draft.id, draft.version, draft.invoice),
    ).rejects.toMatchObject({ code: "validation" });
  });

  it("normalises UK customer postcodes, rejects invalid UK postcodes, and keeps international customer addresses untouched", async () => {
    if (!terms.buyer) throw new Error("Missing fixture buyer.");
    const ukCustomer = await store.saveCustomer(user, companyId, {
      ...terms.buyer,
      id: "customer-uk",
      country: "United Kingdom",
      postalCode: "sw1a1aa",
    });
    expect(ukCustomer.postalCode).toBe("SW1A 1AA");

    await expect(
      store.saveCustomer(user, companyId, {
        ...terms.buyer,
        id: "customer-uk-bad",
        country: "United Kingdom",
        postalCode: "94107",
      }),
    ).rejects.toMatchObject({ code: "validation" });

    const usCustomer = await store.saveCustomer(user, companyId, {
      ...terms.buyer,
      id: "customer-us",
      city: "San Francisco",
      country: "United States",
      postalCode: "94107",
    });
    expect(usCustomer.postalCode).toBe("94107");

    const frCustomer = await store.saveCustomer(user, companyId, {
      ...terms.buyer,
      id: "customer-fr",
      city: "Paris",
      country: "France",
      postalCode: "75001",
    });
    expect(frCustomer.postalCode).toBe("75001");
  });
});
