import { randomUUID } from "node:crypto";
import type { InvoiceTerms } from "@ambial/core/invoices";
import { ukVatRates } from "@ambial/countries/gb";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { toInvoiceLineTax } from "../../lib/vat";
import { migrate } from "../../scripts/migrate.mjs";
import { categoryStore } from "../categories/store";
import { companyStore } from "../company-store";
import { type EmailMessage, type EmailTransport, EmailTransportError } from "../email/transport";
import { invoiceStore } from "../invoice-store";
import { periodLockStore } from "../period-locks/store";
import { RecurringInvoiceError, recurringInvoiceStore } from "./store";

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
  name: "Harbour Client Ltd",
  email: "ap@harbour.test",
  addressLine1: "20 Client Lane",
  addressLine2: "",
  city: "Manchester",
  postalCode: "M1 1AE",
  country: "United Kingdom",
};

describe.skipIf(!databaseUrl)("recurring invoices store (PostgreSQL)", () => {
  const schema = `recurring_invoices_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const companies = companyStore(database);
  const settings = categoryStore(database);
  const invoices = invoiceStore(database);
  const locks = periodLockStore(database);
  const recurring = recurringInvoiceStore(database);

  const owner = randomUUID();
  const viewer = randomUUID();
  const outsider = randomUUID();
  let companyId: string;

  const std20 = toInvoiceLineTax(ukVatRates.standard20);

  function templateTerms(description: string, withVat = true): InvoiceTerms {
    return {
      customer: ukBuyer.name,
      description,
      amount: withVat ? "1200.00" : "1000.00",
      netAmount: "1000.00",
      taxAmount: withVat ? "200.00" : "0.00",
      currency: "GBP",
      issueDate: "2026-04-01",
      dueDate: "2026-05-01",
      seller: ukSeller,
      buyer: ukBuyer,
      sections: [
        {
          id: "sec-1",
          title: "Retainer",
          lines: [
            {
              id: "line-1",
              description: "Monthly product retainer",
              quantity: "1",
              unit: "month",
              rate: "1000.00",
              ...(withVat ? { tax: std20 } : {}),
            },
          ],
        },
      ],
    };
  }

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       VALUES ($1, 'Owner User', 'owner@rec.test', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
              ($2, 'Viewer User', 'viewer@rec.test', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
              ($3, 'Outsider User', 'outsider@rec.test', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [owner, viewer, outsider],
    );
    companyId = (await companies.createCompany(owner, "Northbridge Studio Ltd", gbProfile)).id;
    await database.query(
      "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $2, 'viewer')",
      [companyId, viewer],
    );
    await settings.saveCompanySettings(owner, companyId, {
      vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
      seller: ukSeller,
    });
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("handles month-end draft schedules, auto-issue+email with PDF, email failure resilience, end-date completion, re-anchoring, locks, VAT, concurrency, and cron permissions", async () => {
    const sentEmails: EmailMessage[] = [];
    const okTransport: EmailTransport = {
      provider: "resend",
      async send(msg) {
        sentEmails.push(msg);
        return { provider: "resend", messageId: `rec_msg_${sentEmails.length}` };
      },
    };
    const failingTransport: EmailTransport = {
      provider: "smtp",
      async send() {
        throw new EmailTransportError("provider-error", "SMTP unavailable");
      },
    };

    // 1. Viewer and outsider cannot create schedules.
    await expect(
      recurring.createSchedule(viewer, companyId, {
        name: "Blocked",
        cadence: "monthly",
        actionMode: "draft",
        anchorDate: "2026-01-31",
        paymentTermsDays: 30,
        templateTerms: templateTerms("Retainer"),
      }),
    ).rejects.toBeInstanceOf(RecurringInvoiceError);
    await expect(
      recurring.createSchedule(outsider, companyId, {
        name: "Blocked",
        cadence: "monthly",
        actionMode: "draft",
        anchorDate: "2026-01-31",
        paymentTermsDays: 30,
        templateTerms: templateTerms("Retainer"),
      }),
    ).rejects.toMatchObject({ code: "not-found" });

    // 2. Month-end monthly draft schedule advances Jan 31 -> Feb 28 -> Mar 31 without drift.
    const monthEnd = await recurring.createSchedule(owner, companyId, {
      name: "Harbour month-end retainer",
      cadence: "monthly",
      actionMode: "draft",
      anchorDate: "2026-01-31",
      paymentTermsDays: 14,
      templateTerms: templateTerms("Month-end retainer"),
    });
    expect(monthEnd.nextRunDate).toBe("2026-01-31");

    const run1 = await recurring.runSchedule(owner, companyId, monthEnd.id);
    expect(run1.skipped).toBe(false);
    if (run1.skipped) throw new Error("Expected run1");
    expect(run1.run.status).toBe("created_draft");
    expect(run1.run.scheduledDate).toBe("2026-01-31");
    expect(run1.schedule.nextRunDate).toBe("2026-02-28");

    const run2 = await recurring.runSchedule(owner, companyId, monthEnd.id);
    if (run2.skipped) throw new Error("Expected run2");
    expect(run2.run.scheduledDate).toBe("2026-02-28");
    expect(run2.schedule.nextRunDate).toBe("2026-03-31");

    // Cadence-only edit (even if caller sends historical anchorDate) MUST NOT rewind nextRunDate to Jan 31.
    const cadenceOnly = await recurring.updateSchedule(owner, companyId, monthEnd.id, {
      name: "Harbour month-end retainer",
      cadence: "quarterly",
      actionMode: "draft",
      anchorDate: "2026-01-31",
      paymentTermsDays: 14,
      templateTerms: templateTerms("Month-end retainer"),
    });
    expect(cadenceOnly.nextRunDate).toBe("2026-03-31");

    // Explicitly re-anchoring to a new future date after existing runs works without colliding on occurrence_index.
    const reanchored = await recurring.updateSchedule(owner, companyId, monthEnd.id, {
      name: "Harbour quarterly retainer",
      cadence: "quarterly",
      actionMode: "draft",
      anchorDate: "2026-06-01",
      paymentTermsDays: 30,
      templateTerms: templateTerms("Quarterly retainer"),
    });
    expect(reanchored.nextRunDate).toBe("2026-06-01");
    const run3 = await recurring.runSchedule(owner, companyId, monthEnd.id);
    if (run3.skipped) throw new Error("Expected run3");
    expect(run3.run.scheduledDate).toBe("2026-06-01");
    expect(run3.schedule.nextRunDate).toBe("2026-09-01");
    expect(await recurring.listRuns(owner, companyId, monthEnd.id)).toHaveLength(3);

    // Pause prevents manual generation without polluting lastError; resume restores it.
    const paused = await recurring.setScheduleStatus(owner, companyId, monthEnd.id, "paused");
    expect(paused.status).toBe("paused");
    await expect(recurring.runSchedule(owner, companyId, monthEnd.id)).rejects.toMatchObject({
      code: "validation",
    });
    const stillPaused = (await recurring.listSchedules(owner, companyId)).find(
      (s) => s.id === monthEnd.id,
    );
    expect(stillPaused?.lastError).toBeNull();
    await recurring.setScheduleStatus(owner, companyId, monthEnd.id, "active");

    // 3. Auto-issue + email schedule with 2 occurrences completes automatically on endDate.
    const autoEmail = await recurring.createSchedule(owner, companyId, {
      name: "Auto-emailed retainer",
      cadence: "monthly",
      actionMode: "issue_and_email",
      anchorDate: "2026-04-01",
      endDate: "2026-05-01",
      paymentTermsDays: 30,
      recipientEmail: "ap@harbour.test",
      emailNote: "Thanks for your business.",
      templateTerms: templateTerms("Auto-issued retainer"),
    });

    const emailRun1 = await recurring.runSchedule(owner, companyId, autoEmail.id, {
      emailOptions: { transport: okTransport, baseUrl: "https://books.example.test" },
    });
    if (emailRun1.skipped) throw new Error("Expected emailRun1");
    expect(emailRun1.run.status).toBe("emailed");
    expect(emailRun1.invoiceNumber).toMatch(/^INV-\d{3}$/);
    expect(emailRun1.schedule.status).toBe("active");
    expect(emailRun1.schedule.nextRunDate).toBe("2026-05-01");
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]?.attachments?.[0]?.filename).toBe(`${emailRun1.invoiceNumber}.pdf`);

    // 4. Email failure keeps the issued invoice intact and records lastError on schedule.
    const emailRun2 = await recurring.runSchedule(owner, companyId, autoEmail.id, {
      emailOptions: { transport: failingTransport, baseUrl: "https://books.example.test" },
    });
    if (emailRun2.skipped) throw new Error("Expected emailRun2");
    expect(emailRun2.run.status).toBe("issued");
    expect(emailRun2.emailError).toBe("SMTP unavailable");
    expect(emailRun2.schedule.status).toBe("completed");
    expect(emailRun2.schedule.nextRunDate).toBeNull();
    expect(emailRun2.schedule.lastError).toBe("SMTP unavailable");
    const persistedIssued = await invoices.loadInvoice(owner, companyId, emailRun2.invoiceId);
    expect(persistedIssued?.number).toBe(emailRun2.invoiceNumber);

    // 5. Concurrent due runs generate strictly ONE invoice for a single due occurrence.
    const concurrentSched = await recurring.createSchedule(owner, companyId, {
      name: "Concurrent test retainer",
      cadence: "monthly",
      actionMode: "issue",
      anchorDate: "2026-07-01",
      paymentTermsDays: 15,
      templateTerms: templateTerms("Concurrent retainer"),
    });
    const race = await Promise.all(
      Array.from({ length: 4 }, () =>
        recurring.runSchedule(owner, companyId, concurrentSched.id, {
          onlyWhenDue: true,
          asOfDate: "2026-07-01",
        }),
      ),
    );
    const executed = race.filter((r) => !r.skipped);
    const skipped = race.filter((r) => r.skipped);
    expect(executed).toHaveLength(1);
    expect(skipped).toHaveLength(3);

    // 6. Period lock blocks auto-issuing into a locked period without advancing nextRunDate.
    const lockedSched = await recurring.createSchedule(owner, companyId, {
      name: "Locked period schedule",
      cadence: "monthly",
      actionMode: "issue",
      anchorDate: "2026-02-15",
      paymentTermsDays: 30,
      templateTerms: templateTerms("Locked period retainer"),
    });
    await locks.updateLockDate(owner, companyId, { lockDate: "2026-02-28" });
    await expect(recurring.runSchedule(owner, companyId, lockedSched.id)).rejects.toMatchObject({
      code: "conflict",
    });
    const afterLockList = await recurring.listSchedules(owner, companyId);
    const afterLock = afterLockList.find((s) => s.id === lockedSched.id);
    expect(afterLock?.nextRunDate).toBe("2026-02-15");
    expect(afterLock?.lastError).toBeTruthy();

    // 7. VAT eligibility is enforced on scheduled date (before vat_effective_from rejected).
    await expect(
      recurring.createSchedule(owner, companyId, {
        name: "Pre-VAT schedule",
        cadence: "monthly",
        actionMode: "draft",
        anchorDate: "2025-12-01",
        paymentTermsDays: 30,
        templateTerms: templateTerms("Pre-VAT retainer", true),
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // 8. Cron runner prioritises healthy schedules over older errored ones (no starvation),
    // pauses schedules whose acting member lost permission with a visible error, and recovers
    // once an authorised member resumes the schedule.
    const cronSched = await recurring.createSchedule(owner, companyId, {
      name: "Cron retainer",
      cadence: "monthly",
      actionMode: "draft",
      anchorDate: "2026-07-15",
      paymentTermsDays: 30,
      templateTerms: templateTerms("Cron retainer"),
    });
    // Even with limit: 1 and lockedSched having an older due date (2026-02-15) with lastError set,
    // healthy cronSched (2026-07-15, lastError IS NULL) runs first instead of being starved.
    const cronPrioritised = await recurring.runAllDueForCron({ asOfDate: "2026-07-15", limit: 1 });
    expect(cronPrioritised.results).toHaveLength(1);
    expect(cronPrioritised.results[0]).toMatchObject({
      scheduleId: cronSched.id,
      status: "created_draft",
    });

    // Demote a second creator to viewer: cron pauses their schedule with an actionable error,
    // and owner resuming transfers authorized_by so cron runs it cleanly.
    const tempEditor = randomUUID();
    await database.query(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       VALUES ($1, 'Temp Editor', 'editor@rec.test', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [tempEditor],
    );
    await database.query(
      "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $2, 'bookkeeper')",
      [companyId, tempEditor],
    );
    const revokedSched = await recurring.createSchedule(tempEditor, companyId, {
      name: "Revoked creator schedule",
      cadence: "monthly",
      actionMode: "draft",
      anchorDate: "2026-08-15",
      paymentTermsDays: 30,
      templateTerms: templateTerms("Revoked creator retainer"),
    });
    await database.query(
      "UPDATE company_member SET role = 'viewer' WHERE company_id = $1 AND user_id = $2",
      [companyId, tempEditor],
    );
    const revokedCron = await recurring.runAllDueForCron({ asOfDate: "2026-08-15" });
    const revokedResult = revokedCron.results.find((r) => r.scheduleId === revokedSched.id);
    expect(revokedResult?.status).toBe("failed");
    const pausedAfterRevoke = (await recurring.listSchedules(owner, companyId)).find(
      (s) => s.id === revokedSched.id,
    );
    expect(pausedAfterRevoke?.status).toBe("paused");
    expect(pausedAfterRevoke?.lastError).toContain("no longer has permission");

    // Owner resumes -> transfers authorized_by to owner -> next cron tick succeeds.
    await recurring.setScheduleStatus(owner, companyId, revokedSched.id, "active");
    const recoveredCron = await recurring.runAllDueForCron({ asOfDate: "2026-08-15" });
    expect(
      recoveredCron.results.some(
        (r) => r.scheduleId === revokedSched.id && r.status === "created_draft",
      ),
    ).toBe(true);

    // 9. Zero-decimal JPY recurring schedule round-trips cleanly.
    const jpyTerms: InvoiceTerms = {
      customer: ukBuyer.name,
      description: "Tokyo support retainer",
      amount: "150000",
      currency: "JPY",
      issueDate: "2026-09-01",
      dueDate: "2026-10-01",
      seller: ukSeller,
      buyer: ukBuyer,
      sections: [
        {
          id: "jpy-sec",
          title: "Support",
          lines: [
            {
              id: "jpy-line",
              description: "Monthly support",
              quantity: "1",
              unit: "month",
              rate: "150000",
            },
          ],
        },
      ],
    };
    const jpySched = await recurring.createSchedule(owner, companyId, {
      name: "JPY retainer",
      cadence: "monthly",
      actionMode: "issue",
      anchorDate: "2026-09-01",
      paymentTermsDays: 30,
      templateTerms: jpyTerms,
    });
    const jpyRun = await recurring.runSchedule(owner, companyId, jpySched.id);
    if (jpyRun.skipped) throw new Error("Expected jpyRun");
    const jpyInvoice = await invoices.loadInvoice(owner, companyId, jpyRun.invoiceId);
    expect(jpyInvoice?.invoice.currency).toBe("JPY");
    expect(jpyInvoice?.invoice.amount).toBe("150000");

    // 10. Deregistering VAT after schedule creation blocks running VAT-bearing schedules.
    const vatSched = await recurring.createSchedule(owner, companyId, {
      name: "Post-deregistration VAT schedule",
      cadence: "monthly",
      actionMode: "draft",
      anchorDate: "2026-10-01",
      paymentTermsDays: 30,
      templateTerms: templateTerms("VAT retainer", true),
    });
    await locks.updateLockDate(owner, companyId, {
      lockDate: null,
      reason: "Clear lock before deregistering VAT",
    });
    await settings.saveCompanySettings(owner, companyId, {
      vatSettings: { registered: false, effectiveFrom: null },
      seller: ukSeller,
    });
    await expect(recurring.runSchedule(owner, companyId, vatSched.id)).rejects.toMatchObject({
      code: "validation",
    });

    // Clean delete works for owner, blocked for viewer.
    await expect(recurring.deleteSchedule(viewer, companyId, cronSched.id)).rejects.toBeInstanceOf(
      RecurringInvoiceError,
    );
    await recurring.deleteSchedule(owner, companyId, cronSched.id);
    const finalList = await recurring.listSchedules(owner, companyId);
    expect(finalList.some((s) => s.id === cronSched.id)).toBe(false);
  }, 25_000);
});
