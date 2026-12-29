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
  parseMoney,
  serializeMoney,
} from "@ambial/core/money";
import type { ReportPeriod } from "../lib/reports";
import type { Pool, PoolClient } from "pg";
import { companyTransaction } from "./company-transaction";
import type {
  InvoiceEditorDefaults,
  InvoiceRecord,
  InvoiceSummary,
  InvoiceVoidInfo,
  IssuedInvoice,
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

function record(row: InvoiceRow, voided?: InvoiceVoidInfo | null): InvoiceRecord {
  return {
    id: row.id,
    companyId: row.company_id,
    version: row.version,
    number: row.number,
    invoice: row.terms,
    shareToken: row.share_token,
    ...(voided ? { voided } : {}),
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

async function invoiceSummaries(client: PoolClient, companyId: string): Promise<InvoiceSummary[]> {
  const result = await client.query<InvoiceSummary & { voided: InvoiceVoidInfo | null }>(
    `SELECT i.id, i.number, ${voidProjection} AS voided, jsonb_strip_nulls(jsonb_build_object(
       'customer', terms->'customer', 'description', terms->'description',
       'amount', terms->'amount', 'netAmount', terms->'netAmount', 'taxAmount', terms->'taxAmount',
       'currency', terms->'currency',
       'issueDate', terms->'issueDate', 'dueDate', terms->'dueDate',
       'issuedAt', terms->'issuedAt', 'payment', coalesce(${paymentProjection}, terms->'payment')
     )) AS invoice FROM invoice i ${paymentJoin} ${voidJoin} WHERE i.company_id = $1 ORDER BY i.created_at DESC, i.id`,
    [companyId],
  );
  return result.rows.map(({ voided, ...rest }) => (voided ? { ...rest, voided } : rest));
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

async function assertCompanyInvoiceTaxRates(
  client: Pick<PoolClient, "query">,
  companyId: string,
  draft: InvoiceTerms,
) {
  const taxedLines = (draft.sections ?? [])
    .flatMap((section) => section.lines)
    .filter((line) => line.tax !== undefined);
  if (!taxedLines.length) return;
  const companyResult = await client.query<{ country_code: string | null }>(
    "SELECT country_code FROM company WHERE id = $1",
    [companyId],
  );
  const schedule = getCountryTaxSchedule(companyResult.rows[0]?.country_code ?? null);
  if (!schedule) {
    throw new InvoiceStoreError("validation", t("server.vatCountryRequired"));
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
  const scoped = companyTransaction(
    database,
    () => new InvoiceStoreError("not-found", t("server.companyUnavailable")),
  );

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
      return scoped(userId, companyId, async (client) => {
        const { rows } = await client.query<{ currency: Currency; amount: string }>(
          `SELECT coalesce(i.terms->>'currency', 'GBP') AS currency,
             sum(coalesce(i.terms->>'netAmount', i.terms->>'amount')::numeric)::text AS amount
           FROM invoice i
           WHERE i.company_id = $1 AND i.number IS NOT NULL AND i.terms->>'issueDate' BETWEEN $2 AND $3
             AND NOT EXISTS (SELECT 1 FROM invoice_void v WHERE v.company_id = i.company_id AND v.invoice_id = i.id)
           GROUP BY 1 ORDER BY 1`,
          [companyId, period.from, period.to],
        );
        return rows.map(({ currency, amount }) => serializeMoney(parseMoney(amount, currency)));
      });
    },
    async loadSeller(userId: string, companyId: string): Promise<BillingParty | null> {
      return scoped(userId, companyId, async (client) => {
        const result = await client.query<{ details: BillingParty }>(
          "SELECT details FROM company_billing WHERE company_id = $1",
          [companyId],
        );
        return result.rows[0]?.details ?? null;
      });
    },
    async loadEditorDefaults(userId: string, companyId: string): Promise<InvoiceEditorDefaults> {
      return scoped(userId, companyId, async (client) => {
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
      return scoped(userId, companyId, (client) => invoiceSummaries(client, companyId));
    },
    async loadInvoice(
      userId: string,
      companyId: string,
      id: string,
    ): Promise<InvoiceRecord | null> {
      return scoped(userId, companyId, async (client) => {
        const result = await client.query<
          InvoiceRow & { payment: Invoice["payment"] | null; voided: InvoiceVoidInfo | null }
        >(
          `SELECT i.*, ${paymentProjection} AS payment, ${voidProjection} AS voided
           FROM invoice i ${paymentJoin} ${voidJoin}
           WHERE i.company_id = $1 AND i.id = $2`,
          [companyId, id],
        );
        const row = result.rows[0];
        if (!row) return null;
        const invoice = record(row, row.voided);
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
      return scoped(userId, companyId, async (client) => {
        const draft = validated(() => {
          validateSellerLogo(terms.seller);
          return validateInvoiceTerms(terms);
        });
        await assertCompanyInvoiceTaxRates(client, companyId, draft);
        if (!/^[a-f0-9-]{36}$/.test(draftId))
          throw new InvoiceStoreError("validation", t("server.invoiceDraftIdentityInvalid"));
        const result = await client.query<InvoiceRow>(
          "INSERT INTO invoice (id, company_id, terms) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING RETURNING *",
          [draftId, companyId, JSON.stringify(draft)],
        );
        const created = result.rows[0];
        if (created) return record(created);
        const existing = await locked(client, companyId, draftId);
        if (existing.version !== 1 || !sameInvoiceTerms(existing.terms, draft)) {
          throw new InvoiceStoreError("conflict", t("server.invoiceDraftChanged"));
        }
        return record(existing);
      });
    },
    async saveDraft(
      userId: string,
      companyId: string,
      id: string,
      version: number,
      terms: InvoiceTerms,
    ): Promise<InvoiceRecord> {
      return scoped(userId, companyId, async (client) => {
        const row = await locked(client, companyId, id);
        if (row.number || row.version !== version)
          throw new InvoiceStoreError("conflict", t("server.invoiceSaveChanged"));
        const draft = validated(() => {
          validateSellerLogo(terms.seller);
          return validateInvoiceTerms(terms);
        });
        await assertCompanyInvoiceTaxRates(client, companyId, draft);
        const result = await client.query<InvoiceRow>(
          "UPDATE invoice SET terms = $1, version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *",
          [JSON.stringify(draft), id],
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
      return scoped(userId, companyId, async (client) => {
        const row = await locked(client, companyId, id);
        const reviewedVersion = row.number ? row.issued_from_version : row.version;
        if (reviewedVersion !== version)
          throw new InvoiceStoreError("conflict", t("server.invoiceIssueChanged"));
        if (!sameInvoiceTerms(row.terms, expected)) {
          throw new InvoiceStoreError("conflict", t("server.invoiceIssueChanged"));
        }
        const issued = validated(() => issueInvoice(row.terms, expected, new Date()));
        if (row.number) return record(row);
        const sequence = await client.query<{ last_number: number }>(
          `INSERT INTO invoice_sequence (company_id, last_number) VALUES ($1, 1)
           ON CONFLICT (company_id) DO UPDATE SET last_number = invoice_sequence.last_number + 1 RETURNING last_number`,
          [companyId],
        );
        const next = sequence.rows[0];
        if (!next) throw new Error("Invoice number allocation failed.");
        const number = `INV-${String(next.last_number).padStart(3, "0")}`;
        const result = await client.query<InvoiceRow>(
          `UPDATE invoice SET terms = $1, number = $2, share_token = $3, issued_from_version = version,
           issued_by = $5, version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE id = $4 RETURNING *`,
          [JSON.stringify(issued), number, randomBytes(32).toString("hex"), id, userId],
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
      return scoped(userId, companyId, async (client) => {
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
        const paid = await client.query(
          "SELECT 1 FROM active_invoice_payment_match WHERE company_id = $1 AND invoice_id = $2",
          [companyId, id],
        );
        if (paid.rowCount || row.terms.payment) {
          throw new InvoiceStoreError("conflict", t("server.invoiceVoidPaidConflict"));
        }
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
    async saveCustomer(
      userId: string,
      companyId: string,
      customer: BillingCustomer,
    ): Promise<BillingCustomer> {
      return scoped(userId, companyId, async (client) => {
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
      return scoped(userId, companyId, async (client) => {
        return persistSeller(client, companyId, seller);
      });
    },
    async getPublicInvoice(token: string): Promise<IssuedInvoice | null> {
      if (!/^[a-f0-9]{64}$/.test(token)) return null;
      const result = await database.query<InvoiceRow & { company_name: string }>(
        `SELECT i.*, c.name AS company_name FROM invoice i JOIN company c ON c.id = i.company_id
         WHERE i.share_token = $1 AND i.number IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM invoice_void v WHERE v.company_id = i.company_id AND v.invoice_id = i.id)`,
        [token],
      );
      const row = result.rows[0];
      return row?.number
        ? { number: row.number, invoice: row.terms, companyName: row.company_name }
        : null;
    },
  };
}
