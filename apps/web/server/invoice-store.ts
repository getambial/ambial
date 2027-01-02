import { isBusinessProfile } from "@/lib/business-profile";
import { canRecordVatOn, type CompanyRole } from "@/lib/company-capabilities";
import { validateSellerLogo } from "@/lib/company-logo";
import {
  validateAndNormalizePartyAddress,
  validateAndNormalizeSellerByCountry,
} from "@/lib/country-packs";
import { getCountryTaxSchedule } from "@/lib/vat";
import { invoiceValidationMessage } from "@/lib/invoice-validation-message";
import { t } from "@/i18n/server";
import "server-only";

import { randomBytes, randomUUID } from "node:crypto";
import {
  invoiceCurrency,
  invoiceNetAmount,
  invoiceTaxAmount,
  issueInvoice,
  sameInvoiceTerms,
  validateBillingCustomer,
  validateBillingParty,
  validateInvoiceTerms,
  type BillingCustomer,
  type BillingParty,
  type Invoice,
  type InvoiceTerms,
} from "@ambial/core/invoices";
import {
  type Currency,
  type SerializedMoney,
  createMoney,
  parseMoney,
  serializeMoney,
} from "@ambial/core/money";
import { isValidDateRange } from "../lib/date-range";
import type { ReportPeriod } from "../lib/reports";
import type { Pool, PoolClient } from "pg";
import { companyReadOnly, companyWrite } from "./company-transaction";
import { assertDatesAfterLock, readCompanyLockDate } from "./period-locks/store";
import type {
  InvoiceCreditNoteInfo,
  InvoiceEditorDefaults,
  InvoiceRecord,
  InvoiceSummary,
  InvoiceVoidInfo,
  IssuedInvoice,
  PublicCreditNote,
} from "../lib/invoices";
import { MAX_REVERSAL_REASON_LENGTH } from "../lib/treatments";

import { StoreError } from "@/server/store-error";

export class InvoiceStoreError extends StoreError {}

type InvoiceRow = {
  id: string;
  company_id: string;
  version: number;
  terms: Invoice;
  number: string | null;
  share_token: string | null;
  issued_from_version: number | null;
  created_at: Date;
  updated_at: Date;
};

function record(
  row: InvoiceRow,
  voided?: InvoiceVoidInfo | null,
  creditNote?: InvoiceCreditNoteInfo | null,
): InvoiceRecord {
  return {
    id: row.id,
    companyId: row.company_id,
    version: row.version,
    number: row.number,
    invoice: row.terms,
    shareToken: row.share_token,
    ...(voided ? { voided } : {}),
    ...(creditNote ? { creditNote } : {}),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

const paymentProjection = `CASE WHEN m.transaction_id IS NOT NULL THEN
  jsonb_build_object('lineId', m.transaction_id, 'approvedAt', to_char(m.approved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  END`;
const paymentJoin =
  "LEFT JOIN active_invoice_payment_match m ON m.company_id = i.company_id AND m.invoice_id = i.id";
const voidProjection = `CASE WHEN v.invoice_id IS NOT NULL THEN
  jsonb_build_object('reason', v.reason, 'voidedAt', to_char(v.voided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'voidedByName', coalesce(vu.name, ''))
  END`;
const voidJoin =
  'LEFT JOIN invoice_void v ON v.company_id = i.company_id AND v.invoice_id = i.id LEFT JOIN "user" vu ON vu.id = v.voided_by';
const creditNoteProjection = `CASE WHEN cn.id IS NOT NULL THEN
  jsonb_build_object('id', cn.id, 'number', cn.number, 'issueDate', cn.issue_date::text, 'reason', cn.reason, 'shareToken', cn.share_token, 'issuedAt', to_char(cn.issued_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'issuedByName', coalesce(cnu.name, ''))
  END`;
const creditNoteJoin =
  'LEFT JOIN invoice_credit_note cn ON cn.company_id = i.company_id AND cn.invoice_id = i.id LEFT JOIN "user" cnu ON cnu.id = cn.issued_by';

export function invoiceMonetaryColumns(terms: InvoiceTerms) {
  const currency = invoiceCurrency(terms);
  const gross = parseMoney(terms.amount, currency);
  const net = invoiceNetAmount(terms);
  const tax = invoiceTaxAmount(terms);
  return {
    currency,
    grossMinorUnits: gross.minorUnits.toString(),
    netMinorUnits: net.minorUnits.toString(),
    taxMinorUnits: tax.minorUnits.toString(),
  };
}

async function invoiceSummaries(client: PoolClient, companyId: string): Promise<InvoiceSummary[]> {
  const result = await client.query<
    InvoiceSummary & {
      voided: InvoiceVoidInfo | null;
      creditNote: InvoiceCreditNoteInfo | null;
    }
  >(
    `SELECT i.id, i.number, ${voidProjection} AS voided, ${creditNoteProjection} AS "creditNote", jsonb_strip_nulls(jsonb_build_object(
       'customer', i.terms->'customer', 'description', i.terms->'description',
       'amount', i.terms->'amount', 'netAmount', i.terms->'netAmount', 'taxAmount', i.terms->'taxAmount',
       'currency', i.currency,
       'issueDate', i.terms->'issueDate', 'dueDate', i.terms->'dueDate',
       'issuedAt', i.terms->'issuedAt', 'payment', coalesce(${paymentProjection}, i.terms->'payment')
     )) AS invoice FROM invoice i ${paymentJoin} ${voidJoin} ${creditNoteJoin} WHERE i.company_id = $1 ORDER BY i.created_at DESC, i.id`,
    [companyId],
  );
  return result.rows.map(({ voided, creditNote, ...rest }) => ({
    ...rest,
    ...(voided ? { voided } : {}),
    ...(creditNote ? { creditNote } : {}),
  }));
}

function validated<T>(validate: () => T): T {
  try {
    return validate();
  } catch (error) {
    throw new InvoiceStoreError(
      "validation",
      invoiceValidationMessage(error, t("server.invoiceDetailsInvalid")),
    );
  }
}

type CompanyVatContext = {
  country_code: string | null;
  business_type: string | null;
  vat_registered: boolean;
  vat_effective_from: string | null;
};

export async function readCompanyVatContext(
  client: Pick<PoolClient, "query">,
  companyId: string,
): Promise<CompanyVatContext | null> {
  const companyResult = await client.query<CompanyVatContext>(
    `SELECT country_code, business_type, vat_registered, vat_effective_from::text
     FROM company
     WHERE id = $1
     FOR SHARE`,
    [companyId],
  );
  return companyResult.rows[0] ?? null;
}

export async function assertCompanyInvoiceTaxRates(
  client: Pick<PoolClient, "query">,
  companyId: string,
  draft: InvoiceTerms,
  role: CompanyRole,
  companyContext?: CompanyVatContext | null,
) {
  const taxedLines = (draft.sections ?? [])
    .flatMap((section) => section.lines)
    .filter((line) => line.tax !== undefined);
  if (!taxedLines.length) return;
  const company =
    companyContext !== undefined ? companyContext : await readCompanyVatContext(client, companyId);
  const schedule = getCountryTaxSchedule(company?.country_code ?? null);
  if (!schedule || !company) {
    throw new InvoiceStoreError("validation", t("server.vatCountryRequired"));
  }
  const candidate =
    company.country_code && company.business_type
      ? { countryCode: company.country_code, businessType: company.business_type }
      : null;
  const businessProfile = isBusinessProfile(candidate) ? candidate : null;
  if (
    !canRecordVatOn(
      {
        businessProfile,
        vatSettings: {
          registered: company.vat_registered,
          effectiveFrom: company.vat_effective_from,
        },
      },
      draft.issueDate,
      role,
    )
  ) {
    throw new InvoiceStoreError("validation", t("server.vatRateInvalid"));
  }
  for (const line of taxedLines) {
    const rate = line.tax ? schedule.get(line.tax.rateId) : undefined;
    if (
      !rate ||
      !line.tax ||
      rate.code !== line.tax.code ||
      rate.name !== line.tax.name ||
      rate.percentage !== line.tax.percentage ||
      rate.treatment !== line.tax.treatment
    ) {
      throw new InvoiceStoreError("validation", t("server.vatRateInvalid"));
    }
  }
}

export async function persistSeller(
  client: Pick<PoolClient, "query">,
  companyId: string,
  seller: BillingParty,
): Promise<BillingParty> {
  const companyResult = await client.query<{ country_code: string | null }>(
    "SELECT country_code FROM company WHERE id = $1",
    [companyId],
  );
  const countryCode = companyResult.rows[0]?.country_code ?? null;
  const details = validated(() => {
    validateSellerLogo(seller);
    return validateAndNormalizeSellerByCountry(validateBillingParty(seller), countryCode);
  });
  await client.query(
    "INSERT INTO company_billing (company_id, details) VALUES ($1, $2) ON CONFLICT (company_id) DO UPDATE SET details = EXCLUDED.details",
    [companyId, JSON.stringify(details)],
  );
  return details;
}

export function invoiceStore(database: Pool) {
  const unavailable = () => new InvoiceStoreError("not-found", t("server.companyUnavailable"));
  const forbidden = () => new InvoiceStoreError("validation", t("server.insufficientPermission"));
  const write = companyWrite(database, unavailable, forbidden);
  const readOnly = companyReadOnly(database, unavailable);

  async function locked(client: PoolClient, companyId: string, id: string): Promise<InvoiceRow> {
    const result = await client.query<InvoiceRow>(
      "SELECT * FROM invoice WHERE company_id = $1 AND id = $2 FOR UPDATE",
      [companyId, id],
    );
    const row = result.rows[0];
    if (!row) throw new InvoiceStoreError("not-found", t("server.invoiceUnavailable"));
    return row;
  }

  return {
    async issuedSales(
      userId: string,
      companyId: string,
      period: ReportPeriod,
    ): Promise<SerializedMoney[]> {
      return readOnly(userId, companyId, async (client) => {
        const { rows } = await client.query<{ currency: Currency; minor_units: string }>(
          `WITH sales AS (
             SELECT i.currency, i.net_minor_units AS minor_units
             FROM invoice i
             WHERE i.company_id = $1 AND i.number IS NOT NULL AND i.terms->>'issueDate' BETWEEN $2 AND $3
               AND NOT EXISTS (SELECT 1 FROM invoice_void v WHERE v.company_id = i.company_id AND v.invoice_id = i.id)
             UNION ALL
             SELECT cn.currency, -(cn.net_minor_units::numeric) AS minor_units
             FROM invoice_credit_note cn
             WHERE cn.company_id = $1 AND cn.issue_date BETWEEN $2::date AND $3::date
           )
           SELECT currency, sum(minor_units)::text AS minor_units
           FROM sales GROUP BY 1 ORDER BY 1`,
          [companyId, period.from, period.to],
        );
        return rows.map(({ currency, minor_units }) =>
          serializeMoney(createMoney(BigInt(minor_units), currency)),
        );
      });
    },
    async loadSeller(userId: string, companyId: string): Promise<BillingParty | null> {
      return readOnly(userId, companyId, async (client) => {
        const result = await client.query<{ details: BillingParty }>(
          "SELECT details FROM company_billing WHERE company_id = $1",
          [companyId],
        );
        return result.rows[0]?.details ?? null;
      });
    },
    async loadEditorDefaults(userId: string, companyId: string): Promise<InvoiceEditorDefaults> {
      return readOnly(userId, companyId, async (client) => {
        const customers = await client.query<{ details: BillingCustomer }>(
          "SELECT details FROM billing_customer WHERE company_id = $1 ORDER BY details->>'name', id",
          [companyId],
        );
        const seller = await client.query<{ details: BillingParty }>(
          "SELECT details FROM company_billing WHERE company_id = $1",
          [companyId],
        );
        return {
          customers: customers.rows.map((row) => row.details),
          seller: seller.rows[0]?.details ?? null,
        };
      });
    },
    async listInvoices(userId: string, companyId: string): Promise<InvoiceSummary[]> {
      return readOnly(userId, companyId, (client) => invoiceSummaries(client, companyId));
    },
    async loadInvoice(
      userId: string,
      companyId: string,
      id: string,
    ): Promise<InvoiceRecord | null> {
      return readOnly(userId, companyId, async (client) => {
        const result = await client.query<
          InvoiceRow & {
            payment: Invoice["payment"] | null;
            voided: InvoiceVoidInfo | null;
            creditNote: InvoiceCreditNoteInfo | null;
          }
        >(
          `SELECT i.*, ${paymentProjection} AS payment, ${voidProjection} AS voided, ${creditNoteProjection} AS "creditNote"
           FROM invoice i ${paymentJoin} ${voidJoin} ${creditNoteJoin}
           WHERE i.company_id = $1 AND i.id = $2`,
          [companyId, id],
        );
        const row = result.rows[0];
        if (!row) return null;
        const invoice = record(row, row.voided, row.creditNote);
        if (row.payment) invoice.invoice = { ...invoice.invoice, payment: row.payment };
        return invoice;
      });
    },
    async createDraft(
      userId: string,
      companyId: string,
      terms: InvoiceTerms,
      draftId: string = randomUUID(),
    ): Promise<InvoiceRecord> {
      return write(userId, companyId, "invoices.write", async (client, role) => {
        const draft = validated(() => {
          validateSellerLogo(terms.seller);
          return validateInvoiceTerms(terms);
        });
        if (!/^[a-f0-9-]{36}$/.test(draftId))
          throw new InvoiceStoreError("validation", t("server.invoiceDraftIdentityInvalid"));
        // Lock hierarchy: company FOR SHARE -> invoice FOR UPDATE.
        const companyContext = await readCompanyVatContext(client, companyId);
        const existingResult = await client.query<InvoiceRow>(
          "SELECT * FROM invoice WHERE company_id = $1 AND id = $2 FOR UPDATE",
          [companyId, draftId],
        );
        const existing = existingResult.rows[0];
        if (existing) {
          if (existing.version !== 1 || !sameInvoiceTerms(existing.terms, draft)) {
            throw new InvoiceStoreError("conflict", t("server.invoiceDraftChanged"));
          }
          return record(existing);
        }
        await assertCompanyInvoiceTaxRates(client, companyId, draft, role, companyContext);
        const money = invoiceMonetaryColumns(draft);
        const result = await client.query<InvoiceRow>(
          `INSERT INTO invoice (id, company_id, terms, currency, gross_minor_units, net_minor_units, tax_minor_units)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING RETURNING *`,
          [
            draftId,
            companyId,
            JSON.stringify(draft),
            money.currency,
            money.grossMinorUnits,
            money.netMinorUnits,
            money.taxMinorUnits,
          ],
        );
        const created = result.rows[0];
        if (created) return record(created);
        const raced = await locked(client, companyId, draftId);
        if (raced.version !== 1 || !sameInvoiceTerms(raced.terms, draft)) {
          throw new InvoiceStoreError("conflict", t("server.invoiceDraftChanged"));
        }
        return record(raced);
      });
    },
    async saveDraft(
      userId: string,
      companyId: string,
      id: string,
      version: number,
      terms: InvoiceTerms,
    ): Promise<InvoiceRecord> {
      return write(userId, companyId, "invoices.write", async (client, role) => {
        // Lock hierarchy: company FOR SHARE -> invoice FOR UPDATE.
        const companyContext = await readCompanyVatContext(client, companyId);
        const row = await locked(client, companyId, id);
        if (row.number || row.version !== version)
          throw new InvoiceStoreError("conflict", t("server.invoiceSaveChanged"));
        const draft = validated(() => {
          validateSellerLogo(terms.seller);
          return validateInvoiceTerms(terms);
        });
        await assertCompanyInvoiceTaxRates(client, companyId, draft, role, companyContext);
        const money = invoiceMonetaryColumns(draft);
        const result = await client.query<InvoiceRow>(
          `UPDATE invoice
           SET terms = $1, currency = $3, gross_minor_units = $4, net_minor_units = $5, tax_minor_units = $6,
               version = version + 1, updated_at = CURRENT_TIMESTAMP
           WHERE id = $2 RETURNING *`,
          [
            JSON.stringify(draft),
            id,
            money.currency,
            money.grossMinorUnits,
            money.netMinorUnits,
            money.taxMinorUnits,
          ],
        );
        const saved = result.rows[0];
        if (!saved) throw new Error("Invoice save failed.");
        return record(saved);
      });
    },
    async issue(
      userId: string,
      companyId: string,
      id: string,
      version: number,
      expected: InvoiceTerms,
    ): Promise<InvoiceRecord> {
      return write(userId, companyId, "invoices.write", async (client, role) => {
        const lockDate = await readCompanyLockDate(client, companyId);
        const companyContext = await readCompanyVatContext(client, companyId);
        const row = await locked(client, companyId, id);
        const reviewedVersion = row.number ? row.issued_from_version : row.version;
        if (reviewedVersion !== version)
          throw new InvoiceStoreError("conflict", t("server.invoiceIssueChanged"));
        if (!sameInvoiceTerms(row.terms, expected)) {
          throw new InvoiceStoreError("conflict", t("server.invoiceIssueChanged"));
        }
        const issued = validated(() => issueInvoice(row.terms, expected, new Date()));
        if (row.number) return record(row);
        await assertCompanyInvoiceTaxRates(client, companyId, issued, role, companyContext);
        assertDatesAfterLock(
          lockDate,
          issued.issueDate,
          (message) => new InvoiceStoreError("conflict", message),
        );
        const sequence = await client.query<{ last_number: number }>(
          `INSERT INTO invoice_sequence (company_id, last_number) VALUES ($1, 1)
           ON CONFLICT (company_id) DO UPDATE SET last_number = invoice_sequence.last_number + 1 RETURNING last_number`,
          [companyId],
        );
        const next = sequence.rows[0];
        if (!next) throw new Error("Invoice number allocation failed.");
        const number = `INV-${String(next.last_number).padStart(3, "0")}`;
        const money = invoiceMonetaryColumns(issued);
        const result = await client.query<InvoiceRow>(
          `UPDATE invoice
           SET terms = $1, currency = $6, gross_minor_units = $7, net_minor_units = $8, tax_minor_units = $9,
               number = $2, share_token = $3, issued_from_version = version,
               issued_by = $5, version = version + 1, updated_at = CURRENT_TIMESTAMP
           WHERE id = $4 RETURNING *`,
          [
            JSON.stringify(issued),
            number,
            randomBytes(32).toString("hex"),
            id,
            userId,
            money.currency,
            money.grossMinorUnits,
            money.netMinorUnits,
            money.taxMinorUnits,
          ],
        );
        const saved = result.rows[0];
        if (!saved) throw new Error("Invoice issue failed.");
        return record(saved);
      });
    },
    async voidInvoice(
      userId: string,
      companyId: string,
      id: string,
      version: number,
      reason: string,
    ): Promise<InvoiceRecord> {
      const trimmed = typeof reason === "string" ? reason.trim() : "";
      if (!trimmed || trimmed.length > MAX_REVERSAL_REASON_LENGTH) {
        throw new InvoiceStoreError("validation", t("server.invoiceVoidReasonRequired"));
      }
      return write(userId, companyId, "invoices.write", async (client) => {
        const lockDate = await readCompanyLockDate(client, companyId);
        const row = await locked(client, companyId, id);
        if (!row.number || !row.terms.issuedAt) {
          throw new InvoiceStoreError("validation", t("server.invoiceVoidOnlyIssued"));
        }
        if (row.version !== version) {
          throw new InvoiceStoreError("conflict", t("server.invoiceIssueChanged"));
        }
        const alreadyVoid = await client.query(
          "SELECT 1 FROM invoice_void WHERE company_id = $1 AND invoice_id = $2",
          [companyId, id],
        );
        if (alreadyVoid.rowCount) {
          throw new InvoiceStoreError("conflict", t("server.invoiceAlreadyVoided"));
        }
        const alreadyCredited = await client.query(
          "SELECT 1 FROM invoice_credit_note WHERE company_id = $1 AND invoice_id = $2",
          [companyId, id],
        );
        if (alreadyCredited.rowCount) {
          throw new InvoiceStoreError("conflict", t("server.invoiceCreditedCannotVoid"));
        }
        const paid = await client.query(
          "SELECT 1 FROM active_invoice_payment_match WHERE company_id = $1 AND invoice_id = $2",
          [companyId, id],
        );
        if (paid.rowCount || row.terms.payment) {
          throw new InvoiceStoreError("conflict", t("server.invoiceVoidPaidConflict"));
        }
        assertDatesAfterLock(
          lockDate,
          row.terms.issueDate,
          (message) => new InvoiceStoreError("conflict", message),
        );
        const inserted = await client.query<{ voided_at: Date }>(
          `INSERT INTO invoice_void (invoice_id, company_id, reason, voided_by)
           VALUES ($1, $2, $3, $4)
           RETURNING voided_at`,
          [id, companyId, trimmed, userId],
        );
        const userResult = await client.query<{ name: string }>(
          'SELECT name FROM "user" WHERE id = $1',
          [userId],
        );
        const voidedAt = inserted.rows[0]?.voided_at ?? new Date();
        return record(row, {
          reason: trimmed,
          voidedAt: voidedAt.toISOString(),
          voidedByName: userResult.rows[0]?.name ?? "",
        });
      });
    },
    async issueCreditNote(
      userId: string,
      companyId: string,
      invoiceId: string,
      version: number,
      input: { issueDate: string; reason: string },
    ): Promise<InvoiceRecord> {
      const trimmedReason = typeof input?.reason === "string" ? input.reason.trim() : "";
      if (!trimmedReason || trimmedReason.length > MAX_REVERSAL_REASON_LENGTH) {
        throw new InvoiceStoreError("validation", t("server.creditNoteReasonRequired"));
      }
      const issueDate = typeof input?.issueDate === "string" ? input.issueDate.trim() : "";
      if (!isValidDateRange({ from: issueDate, to: issueDate }, "9999-12-31")) {
        throw new InvoiceStoreError("validation", t("server.creditNoteDateInvalid"));
      }
      return write(userId, companyId, "invoices.write", async (client) => {
        const lockDate = await readCompanyLockDate(client, companyId);
        const row = await locked(client, companyId, invoiceId);
        if (!row.number || !row.terms.issuedAt) {
          throw new InvoiceStoreError("validation", t("server.creditNoteOnlyIssued"));
        }
        if (row.version !== version) {
          throw new InvoiceStoreError("conflict", t("server.invoiceIssueChanged"));
        }
        if (issueDate < row.terms.issueDate) {
          throw new InvoiceStoreError("validation", t("server.creditNoteDateInvalid"));
        }
        const alreadyVoid = await client.query(
          "SELECT 1 FROM invoice_void WHERE company_id = $1 AND invoice_id = $2",
          [companyId, invoiceId],
        );
        if (alreadyVoid.rowCount) {
          throw new InvoiceStoreError("conflict", t("server.creditNoteVoidedConflict"));
        }
        const alreadyCredited = await client.query(
          "SELECT 1 FROM invoice_credit_note WHERE company_id = $1 AND invoice_id = $2",
          [companyId, invoiceId],
        );
        if (alreadyCredited.rowCount) {
          throw new InvoiceStoreError("conflict", t("server.creditNoteAlreadyIssued"));
        }
        assertDatesAfterLock(
          lockDate,
          issueDate,
          (message) => new InvoiceStoreError("conflict", message),
        );

        const currency = invoiceCurrency(row.terms);
        const gross = parseMoney(row.terms.amount, currency);
        const net = invoiceNetAmount(row.terms);
        const tax = invoiceTaxAmount(row.terms);

        const sequence = await client.query<{ last_number: number }>(
          `INSERT INTO credit_note_sequence (company_id, last_number) VALUES ($1, 1)
           ON CONFLICT (company_id) DO UPDATE SET last_number = credit_note_sequence.last_number + 1
           RETURNING last_number`,
          [companyId],
        );
        const next = sequence.rows[0];
        if (!next) throw new Error("Credit note number allocation failed.");
        const number = `CN-${String(next.last_number).padStart(3, "0")}`;
        const id = randomUUID();
        const shareToken = randomBytes(32).toString("hex");

        const inserted = await client.query<{ issued_at: Date }>(
          `INSERT INTO invoice_credit_note (
             id, company_id, invoice_id, number, share_token, issue_date, reason,
             currency, gross_minor_units, net_minor_units, tax_minor_units, terms, issued_by
           ) VALUES ($1,$2,$3,$4,$5,$6::date,$7,$8,$9,$10,$11,$12,$13)
           RETURNING issued_at`,
          [
            id,
            companyId,
            invoiceId,
            number,
            shareToken,
            issueDate,
            trimmedReason,
            currency,
            gross.minorUnits.toString(),
            net.minorUnits.toString(),
            tax.minorUnits.toString(),
            JSON.stringify(row.terms),
            userId,
          ],
        );
        const paymentRow = await client.query<{ payment: Invoice["payment"] | null }>(
          `SELECT ${paymentProjection} AS payment FROM invoice i ${paymentJoin}
           WHERE i.company_id = $1 AND i.id = $2`,
          [companyId, invoiceId],
        );
        const userResult = await client.query<{ name: string }>(
          'SELECT name FROM "user" WHERE id = $1',
          [userId],
        );
        const issuedAt = inserted.rows[0]?.issued_at ?? new Date();
        const rec = record(row, null, {
          id,
          number,
          issueDate,
          reason: trimmedReason,
          shareToken,
          issuedAt: issuedAt.toISOString(),
          issuedByName: userResult.rows[0]?.name ?? "",
        });
        const payment = paymentRow.rows[0]?.payment;
        if (payment) rec.invoice = { ...rec.invoice, payment };
        return rec;
      });
    },
    async saveCustomer(
      userId: string,
      companyId: string,
      customer: BillingCustomer,
    ): Promise<BillingCustomer> {
      return write(userId, companyId, "invoices.write", async (client) => {
        const details = validated(() =>
          validateAndNormalizePartyAddress(validateBillingCustomer(customer)),
        );
        await client.query(
          "INSERT INTO billing_customer (company_id, id, details) VALUES ($1, $2, $3) ON CONFLICT (company_id, id) DO UPDATE SET details = EXCLUDED.details",
          [companyId, details.id, JSON.stringify(details)],
        );
        return details;
      });
    },
    async saveSeller(
      userId: string,
      companyId: string,
      seller: BillingParty,
    ): Promise<BillingParty> {
      return write(userId, companyId, "settings.manage", async (client) => {
        return persistSeller(client, companyId, seller);
      });
    },
    async getPublicInvoice(token: string): Promise<IssuedInvoice | null> {
      if (!/^[a-f0-9]{64}$/.test(token)) return null;
      const result = await database.query<
        InvoiceRow & { company_name: string; currency: Currency }
      >(
        `SELECT i.*, c.name AS company_name FROM invoice i JOIN company c ON c.id = i.company_id
         WHERE i.share_token = $1 AND i.number IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM invoice_void v WHERE v.company_id = i.company_id AND v.invoice_id = i.id)`,
        [token],
      );
      const row = result.rows[0];
      if (!row?.number) return null;
      const hydratedTerms: Invoice = row.terms.currency
        ? row.terms
        : { ...row.terms, currency: row.currency };
      return { number: row.number, invoice: hydratedTerms, companyName: row.company_name };
    },
    async getPublicCreditNote(token: string): Promise<PublicCreditNote | null> {
      if (!/^[a-f0-9]{64}$/.test(token)) return null;
      const result = await database.query<{
        number: string;
        issue_date: string;
        reason: string;
        currency: Currency;
        terms: Invoice;
        original_invoice_number: string;
        company_name: string;
      }>(
        `SELECT cn.number, cn.issue_date::text, cn.reason, cn.currency, cn.terms,
                i.number AS original_invoice_number, c.name AS company_name
         FROM invoice_credit_note cn
         JOIN invoice i ON i.company_id = cn.company_id AND i.id = cn.invoice_id
         JOIN company c ON c.id = cn.company_id
         WHERE cn.share_token = $1 AND i.number IS NOT NULL`,
        [token],
      );
      const row = result.rows[0];
      if (!row) return null;
      const hydratedTerms: Invoice = row.terms.currency
        ? row.terms
        : { ...row.terms, currency: row.currency };
      return {
        number: row.number,
        originalInvoiceNumber: row.original_invoice_number,
        originalIssueDate: hydratedTerms.issueDate,
        issueDate: row.issue_date,
        reason: row.reason,
        invoice: hydratedTerms,
        companyName: row.company_name,
      };
    },
  };
}
