import "server-only";

import { createHash, createHmac } from "node:crypto";
import type { Pool } from "pg";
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

export const DEMO_EMAIL = "demo@ambial.example";
export const DEMO_NAME = "Alex Demo";
export const DEMO_COMPANY_NAME = "Northbridge Studio Ltd";

export function isDemoEnabled(): boolean {
  return process.env.AMBIAL_DEMO_ENABLED === "true";
}

export function demoPassword(): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must contain at least 32 characters.");
  }
  return createHmac("sha256", secret).update("ambial-demo-password-v1").digest("hex");
}

function shiftDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function minimalPdf(label: string): Uint8Array<ArrayBuffer> {
  const safe = label.replace(/[()\\]/g, "");
  return new TextEncoder().encode(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R >> endobj\n4 0 obj << /Length ${safe.length + 24} >> stream\nBT /F1 12 Tf 20 80 Td (${safe}) Tj ET\nendstream endobj\n%%EOF\n`,
  );
}

async function findExistingDemoWorkspace(
  database: Pool,
): Promise<{ userId: string; companyId: string } | null> {
  // Match the oldest company owned by DEMO_EMAIL rather than mutable display name, so renaming it cannot trigger re-seeding.
  const result = await database.query<{ user_id: string; company_id: string }>(
    `SELECT u.id AS user_id, c.id AS company_id
     FROM "user" u
     JOIN company_member m ON m.user_id = u.id
     JOIN company c ON c.id = m.company_id
     WHERE u.email = $1
     ORDER BY c.created_at ASC, c.id ASC
     LIMIT 1`,
    [DEMO_EMAIL],
  );
  const row = result.rows[0];
  return row ? { userId: row.user_id, companyId: row.company_id } : null;
}

export async function seedDemoCompany(
  database: Pool,
  userId: string,
  today = new Date().toISOString().slice(0, 10),
): Promise<string> {
  const existing = await database.query<{ id: string }>(
    `SELECT c.id FROM company c
     JOIN company_member m ON m.company_id = c.id
     WHERE m.user_id = $1
     ORDER BY c.created_at ASC, c.id ASC
     LIMIT 1`,
    [userId],
  );
  if (existing.rows[0]) return existing.rows[0].id;

  const companies = companyStore(database);

  const d0 = shiftDays(today, -12);
  const d1 = shiftDays(today, -11);
  const d2 = shiftDays(today, -10);
  const d3 = shiftDays(today, -9);
  const d4 = shiftDays(today, -8);
  const d5 = shiftDays(today, -7);
  const d6 = shiftDays(today, -6);
  const d7 = shiftDays(today, -5);
  const d8 = shiftDays(today, -4);
  const d9 = shiftDays(today, -2);
  const d10 = shiftDays(today, -1);

  const company = await companies.createCompany(userId, DEMO_COMPANY_NAME, {
    countryCode: "GB",
    businessType: "limited-company",
  });

  const invoices = invoiceStore(database);
  const statements = statementStore(database);
  const expenses = expenseStore(database);
  const payments = paymentStore(database);
  const loans = directorLoanStore(database);
  const personal = personalExpenseStore(database);
  const treatments = bankTreatmentStore(database);
  const openings = openingBalanceStore(database);
  const stripe = stripePayoutStore(database);
  const categories = await categoryStore(database).loadCategories(userId, company.id);
  const category = (id: string) => {
    const foundCategory =
      categories.items.find((item) => item.id === id && !item.archived) ??
      categories.items.find((item) => !item.archived);
    if (!foundCategory) throw new Error(`Missing category: ${id}`);
    return foundCategory;
  };
  const subscriptionsCat = category("subscriptions");
  const officeCat = category("office");
  const travelCat = category("travel");

  const receipts = receiptStore(database);

  const seller = await invoices.saveSeller(userId, company.id, {
    name: DEMO_COMPANY_NAME,
    addressLine1: "10 High Street",
    addressLine2: "",
    city: "London",
    postalCode: "EC1A 1BB",
    country: "United Kingdom",
    email: "accounts@northbridge.example",
    companyNumber: "12345678",
    accountHolder: DEMO_COMPANY_NAME,
    bankName: "Revolut Business",
    sortCode: "04-00-75",
    accountNumber: "12345678",
    paymentTermsDays: 30,
    paymentInstructions: "Payment due within 30 days by bank transfer.",
  });

  // Revolut statement CSV (opening balance before d1 is GBP 4,000.00)
  const revolutHeaders = [
    "Date completed (UTC)",
    "ID",
    "Type",
    "State",
    "Description",
    "Reference",
    "Account",
    "Payment currency",
    "Total amount",
    "Amount",
    "Orig currency",
    "Orig amount",
    "Fee",
    "Fee currency",
    "Balance",
    "Exchange rate",
  ].join(",");
  const revRow = (
    date: string,
    id: string,
    type: string,
    description: string,
    reference: string,
    amount: string,
    balance: string,
  ) =>
    [
      date,
      id,
      type,
      "COMPLETED",
      description,
      reference,
      "Main",
      "GBP",
      amount,
      amount,
      "GBP",
      amount,
      "0.00",
      "GBP",
      balance,
      "",
    ].join(",");

  const revolutCsv = [
    revolutHeaders,
    revRow(d10, "demo-tx-10", "CARD_PAYMENT", "CLOUDFLARE", "", "-24.00", "7633.00"),
    revRow(d9, "demo-tx-9", "CARD_PAYMENT", "FIGMA INC", "", "-36.00", "7657.00"),
    revRow(d8, "demo-tx-8", "TRANSFER", "HMRC CORPORATION TAX", "CT payment", "-650.00", "7693.00"),
    revRow(d7, "demo-tx-7", "TRANSFER", "ALEX FOUNDER", "Loan repayment", "-400.00", "8343.00"),
    revRow(d6, "demo-tx-6", "CARD_REFUND", "LINEAR SOFTWARE", "", "12.00", "8743.00"),
    revRow(d5, "demo-tx-5", "TOPUP", "STRIPE PAYMENTS UK LTD", "po_demo_001", "1441.50", "8731.00"),
    revRow(d4, "demo-tx-4", "TOPUP", "ACME DESIGN LTD", "INV-0001", "2400.00", "7289.50"),
    revRow(d3, "demo-tx-3", "CARD_PAYMENT", "HETZNER CLOUD", "", "-62.50", "4889.50"),
    revRow(d2, "demo-tx-2", "CARD_PAYMENT", "LINEAR SOFTWARE", "", "-48.00", "4952.00"),
    revRow(d1, "demo-tx-1", "TOPUP", "ALEX FOUNDER", "Director loan", "1000.00", "5000.00"),
  ].join("\n");

  const revHash = createHash("sha256").update(revolutCsv).digest("hex");
  await statements.confirm(userId, company.id, revolutCsv, revHash);

  // Save opening wallet balance (£4,000.00 as at d0) so Balance Sheet reconciles cleanly
  await openings.saveOpeningBalance(userId, company.id, {
    accountKind: "wallet",
    provider: "revolut",
    account: "Main",
    currency: "GBP",
    amount: "4000.00",
    asOfDate: d0,
  });

  const rows = await statements.listTransactions(userId, company.id);
  const bySource = (description: string, type?: string) => {
    const match = rows.find(
      (row) => row.description === description && (!type || row.type === type),
    );
    if (!match) throw new Error(`Missing demo row: ${description}`);
    return match;
  };

  // 1. Director loan advance
  const loanAdvance = rows.find(
    (row) => row.description === "ALEX FOUNDER" && BigInt(row.amount.minorUnits) > 0n,
  );
  const loanRepay = rows.find(
    (row) => row.description === "ALEX FOUNDER" && BigInt(row.amount.minorUnits) < 0n,
  );
  if (!loanAdvance || !loanRepay) throw new Error("Missing demo loan rows");
  await loans.recordDirectorLoan(userId, company.id, {
    transactionId: loanAdvance.id,
    evidenceHash: loanAdvance.evidenceHash,
  });

  // 2. Approved bank expenses + receipts
  const linear = bySource("LINEAR SOFTWARE", "CARD_PAYMENT");
  await expenses.recordExpense(userId, company.id, {
    transactionId: linear.id,
    evidenceHash: linear.evidenceHash,
    category: subscriptionsCat.id,
    categoryName: subscriptionsCat.name,
    expenseDescription: "Team issue tracking",
  });
  const linearReceipt = await receipts.uploadReceipt(
    userId,
    company.id,
    new File([minimalPdf("Linear Software Receipt GBP 48.00")], "linear-receipt.pdf", {
      type: "application/pdf",
    }),
  );
  await receipts.setReceiptLink(userId, company.id, linearReceipt.id, null, linear.id);

  const hetzner = bySource("HETZNER CLOUD", "CARD_PAYMENT");
  await expenses.recordExpense(userId, company.id, {
    transactionId: hetzner.id,
    evidenceHash: hetzner.evidenceHash,
    category: officeCat.id,
    categoryName: officeCat.name,
    expenseDescription: "Production cloud servers",
  });
  const hetznerReceipt = await receipts.uploadReceipt(
    userId,
    company.id,
    new File([minimalPdf("Hetzner Cloud Invoice GBP 62.50")], "hetzner-invoice.pdf", {
      type: "application/pdf",
    }),
  );
  await receipts.setReceiptLink(userId, company.id, hetznerReceipt.id, null, hetzner.id);

  // Unmatched receipt waiting in Documents for visitors to link
  await receipts.uploadReceipt(
    userId,
    company.id,
    new File([minimalPdf("Cloudflare Invoice GBP 24.00")], "cloudflare-invoice.pdf", {
      type: "application/pdf",
    }),
  );

  // 3. Invoices: 1 paid (matched to ACME DESIGN LTD), 1 unpaid (Beacon Labs Ltd)
  const acmeBuyer = await invoices.saveCustomer(userId, company.id, {
    id: "demo-customer-acme",
    name: "Acme Design Ltd",
    addressLine1: "24 Clerkenwell Road",
    addressLine2: "",
    city: "London",
    postalCode: "EC1M 5PS",
    country: "United Kingdom",
    email: "ap@acmedesign.example",
  });
  const paidDraft = await invoices.createDraft(userId, company.id, {
    customer: acmeBuyer.name,
    buyer: acmeBuyer,
    seller,
    description: "Product design sprint",
    amount: "2400.00",
    currency: "GBP",
    issueDate: d2,
    dueDate: shiftDays(d2, 30),
  });
  const paidInvoice = await invoices.issue(
    userId,
    company.id,
    paidDraft.id,
    paidDraft.version,
    paidDraft.invoice,
  );
  const acmeDeposit = bySource("ACME DESIGN LTD");
  await payments.matchPayment(userId, company.id, {
    transactionId: acmeDeposit.id,
    evidenceHash: acmeDeposit.evidenceHash,
    invoiceId: paidInvoice.id,
    invoiceVersion: paidInvoice.version,
  });

  const beaconBuyer = await invoices.saveCustomer(userId, company.id, {
    id: "demo-customer-beacon",
    name: "Beacon Labs Ltd",
    addressLine1: "5 Shoreditch High Street",
    addressLine2: "",
    city: "London",
    postalCode: "E1 6PG",
    country: "United Kingdom",
    email: "finance@beaconlabs.example",
  });
  const unpaidDraft = await invoices.createDraft(userId, company.id, {
    customer: beaconBuyer.name,
    buyer: beaconBuyer,
    seller,
    description: "Architecture advisory",
    amount: "1800.00",
    currency: "GBP",
    issueDate: d6,
    dueDate: shiftDays(d6, 30),
  });
  await invoices.issue(
    userId,
    company.id,
    unpaidDraft.id,
    unpaidDraft.version,
    unpaidDraft.invoice,
  );

  // 4. Stripe itemized payout CSV import & bank payout match
  const stripeCsv = [
    "automatic_payout_id,automatic_payout_effective_at_utc,balance_transaction_id,created_utc,reporting_category,currency,gross,fee,net,description",
    `po_demo_001,${d5} 08:00:00,txn_demo_1,${d3} 11:20:00,charge,gbp,800.00,12.20,787.80,Annual subscription`,
    `po_demo_001,${d5} 08:00:00,txn_demo_2,${d4} 15:05:00,charge,gbp,750.00,11.30,738.70,Team plan`,
    `po_demo_001,${d5} 08:00:00,txn_demo_3,${d4} 16:40:00,refund,gbp,-85.00,0.00,-85.00,Pro-rata refund`,
    `po_demo_001,${d5} 08:00:00,txn_demo_payout,${d5} 08:00:00,payout,gbp,-1441.50,0.00,-1441.50,STRIPE PAYOUT`,
  ].join("\n");
  const stripeHash = createHash("sha256").update(stripeCsv).digest("hex");
  await stripe.confirmPayouts(userId, company.id, stripeCsv, stripeHash);
  const stripeDeposit = bySource("STRIPE PAYMENTS UK LTD");
  const candidates = await stripe.listPayoutCandidates(userId, company.id, stripeDeposit.id);
  const candidate = candidates[0];
  if (candidate) {
    await stripe.matchPayout(userId, company.id, {
      approvalId: "demo-stripe-match-1",
      transactionId: stripeDeposit.id,
      evidenceHash: stripeDeposit.evidenceHash,
      batchId: candidate.batchId,
    });
  }

  // 5. Card refund (expense-refund)
  const linearRefund = bySource("LINEAR SOFTWARE", "CARD_REFUND");
  await treatments.recordTreatment(userId, company.id, {
    approvalId: "demo-treatment-refund-1",
    transactionId: linearRefund.id,
    evidenceHash: linearRefund.evidenceHash,
    kind: "expense-refund",
    category: subscriptionsCat.id,
    categoryName: subscriptionsCat.name,
    note: "Seat reduction credit",
  });

  // 6. Director loan partial repayment (£400 of £1,000)
  await loans.recordDirectorLoanRepayment(userId, company.id, {
    transactionId: loanRepay.id,
    evidenceHash: loanRepay.evidenceHash,
    expectedBefore: { currency: "GBP", minorUnits: "100000" },
  });

  // 7. Personal expense paid by founder
  await personal.recordPersonalExpense(userId, company.id, {
    approvalId: "demo-personal-1",
    supplier: "Trainline UK",
    date: d7,
    amount: { currency: "GBP", minorUnits: "3900" },
    category: travelCat.id,
    categoryName: travelCat.name,
    purpose: "Client workshop train ticket",
    receiptId: null,
  });

  // 8. HMRC Corporation Tax payment
  const hmrc = bySource("HMRC CORPORATION TAX");
  await treatments.recordTreatment(userId, company.id, {
    approvalId: "demo-treatment-tax-1",
    transactionId: hmrc.id,
    evidenceHash: hmrc.evidenceHash,
    kind: "tax-payment",
    note: "Prior year Corporation Tax",
  });

  // Note: FIGMA INC and CLOUDFLARE remain in "To review" so visitors can test the review workflow.
  return company.id;
}

export async function ensureDemoWorkspace(
  database: Pool,
  signUp: (body: { name: string; email: string; password: string }) => Promise<unknown>,
): Promise<{ userId: string; companyId: string }> {
  // Fast path: avoid acquiring the global advisory lock once the demo workspace already exists.
  const ready = await findExistingDemoWorkspace(database);
  if (ready) return ready;

  const client = await database.connect();
  try {
    // Advisory lock namespace 524561: key 1 = schema migrations (migrate.mjs), key 42 = demo workspace seed.
    await client.query("SELECT pg_advisory_lock(524561, 42)");
    const afterLock = await findExistingDemoWorkspace(database);
    if (afterLock) return afterLock;

    const existingUser = await client.query<{ id: string }>(
      `SELECT id FROM "user" WHERE email = $1 LIMIT 1`,
      [DEMO_EMAIL],
    );
    let userId = existingUser.rows[0]?.id;
    if (!userId) {
      await signUp({ name: DEMO_NAME, email: DEMO_EMAIL, password: demoPassword() });
      const created = await client.query<{ id: string }>(
        `SELECT id FROM "user" WHERE email = $1 LIMIT 1`,
        [DEMO_EMAIL],
      );
      userId = created.rows[0]?.id;
      if (!userId) throw new Error("Demo user could not be created.");
    }
    const companyId = await seedDemoCompany(database, userId);
    return { userId, companyId };
  } finally {
    await client.query("SELECT pg_advisory_unlock(524561, 42)").catch(() => {});
    client.release();
  }
}
