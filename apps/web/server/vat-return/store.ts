import "server-only";

import type { CountryPackRegistry } from "@ambial/core/country";
import { type FxRateInput, createFxRateTable, tryConvertMoney } from "@ambial/core/fx";
import { type Invoice, invoiceCurrency, invoiceTaxSummary } from "@ambial/core/invoices";
import {
  type Currency,
  type Money,
  createMoney,
  negateMoney,
  parseMoney,
  serializeMoney,
} from "@ambial/core/money";
import { MAX_RATE_AGE_DAYS } from "@ambial/core/reporting";
import { createTaxRate, type TaxRate, type TaxTreatment } from "@ambial/core/tax";
import { calculateUkVatReturn, type UkVatReturnEntry } from "@ambial/countries/gb";
import type { Pool } from "pg";
import { t } from "@/i18n/server";
import { isFeatureAccessible } from "../../lib/company-capabilities";
import { countryPackRegistry, resolveAddressCountryCode } from "../../lib/country-packs";
import { isEcbBackedCurrency } from "../../lib/currencies";
import { isValidDateRange } from "../../lib/date-range";
import type { ReportPeriod } from "../../lib/reports";
import type {
  UkVatReturnView,
  VatReturnAuditEntry,
  VatReturnMissingFxItem,
  VatReturnUnratedItem,
} from "../../lib/vat";
import { readCompanyCapabilitiesInTx } from "../company-capabilities";
import { syncedBankProvidersFromRegistry } from "../bank-sync/registry";
import type { BankConnectorRegistryMap } from "../bank-sync/types";
import { InvoiceStoreError } from "../invoice-store";
import { loadEcbRates } from "../reporting/fx";
import { parameters, pendingReviewCount } from "../reporting/queries";

type InvoiceVatRow = {
  id: string;
  number: string;
  terms: Invoice;
};

type CreditNoteVatRow = {
  id: string;
  invoice_id: string;
  number: string;
  issue_date: string;
  currency: Currency;
  terms: Invoice;
};

type ExpenseVatRow = {
  id: string;
  source_kind: "bank-expense" | "personal-expense";
  label: string;
  expense_date: string;
  currency: Currency;
  minor_units: string;
  vat_rate_id: string | null;
  net_minor_units: string | null;
  vat_minor_units: string | null;
  reverse_charge_vat_minor_units: string | null;
  vat_rate_code: string | null;
  vat_rate_name: string | null;
  vat_rate_percentage: string | null;
  vat_treatment: TaxTreatment | null;
  vat_recoverable: boolean | null;
};

export function vatReturnStore(
  database: Pool,
  readRates: (
    database: Pool,
    from: string,
    to: string,
  ) => Promise<readonly FxRateInput[]> = loadEcbRates,
  registry: CountryPackRegistry = countryPackRegistry,
  connectorRegistry?: BankConnectorRegistryMap,
) {
  const syncedProviders = syncedBankProvidersFromRegistry(connectorRegistry);
  return {
    async loadUkVatReturn(
      userId: string,
      companyId: string,
      period: ReportPeriod,
    ): Promise<UkVatReturnView> {
      const client = await database.connect();
      let snapshot: {
        countryCode: string | null;
        vatRegistered: boolean;
        vatEffectiveFrom: string | null;
        invoices: InvoiceVatRow[];
        creditNotes: CreditNoteVatRow[];
        expenses: ExpenseVatRow[];
        pendingCount: number;
      };
      try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const membership = await client.query<{
          country_code: string | null;
          vat_registered: boolean;
          vat_effective_from: string | null;
        }>(
          `SELECT c.country_code, c.vat_registered, c.vat_effective_from::text
           FROM company_member m
           JOIN company c ON c.id = m.company_id
           WHERE m.company_id = $1 AND m.user_id = $2`,
          [companyId, userId],
        );
        const company = membership.rows[0];
        if (!company) throw new InvoiceStoreError("not-found", t("server.companyUnavailable"));
        const capabilities = await readCompanyCapabilitiesInTx(client, userId, companyId, registry);
        const isUkFilingJurisdiction =
          company.country_code === null ||
          (company.country_code === "GB" && capabilities?.modules.includes("gb:vat-return"));
        if (
          !capabilities ||
          !isUkFilingJurisdiction ||
          !isFeatureAccessible(capabilities.vat.report)
        ) {
          throw new InvoiceStoreError("not-found", t("server.companyUnavailable"));
        }
        if (!isValidDateRange(period, "9999-12-31")) {
          throw new InvoiceStoreError("validation", t("server.dateRangeInvalid"));
        }

        const invoices = await client.query<InvoiceVatRow>(
          `SELECT i.id, i.number, i.terms
           FROM invoice i
           WHERE i.company_id = $1 AND i.number IS NOT NULL
             AND i.terms->>'issueDate' BETWEEN $2 AND $3
             AND NOT EXISTS (SELECT 1 FROM invoice_void v WHERE v.company_id = i.company_id AND v.invoice_id = i.id)
           ORDER BY i.terms->>'issueDate', i.id`,
          parameters(companyId, period),
        );

        const creditNotes = await client.query<CreditNoteVatRow>(
          `SELECT cn.id, cn.invoice_id, cn.number, cn.issue_date::text, cn.currency, cn.terms
           FROM invoice_credit_note cn
           WHERE cn.company_id = $1 AND cn.issue_date BETWEEN $2::date AND $3::date
           ORDER BY cn.issue_date, cn.id`,
          parameters(companyId, period),
        );

        const expenses = await client.query<ExpenseVatRow>(
          `SELECT e.transaction_id AS id, 'bank-expense'::text AS source_kind,
             coalesce(e.expense_description, e.description) AS label,
             e.expense_date::text, e.currency, e.minor_units,
             e.vat_rate_id, e.net_minor_units, e.vat_minor_units, e.reverse_charge_vat_minor_units,
             e.vat_rate_code, e.vat_rate_name, e.vat_rate_percentage, e.vat_treatment, e.vat_recoverable
           FROM current_statement_expense e
           JOIN statement_transaction t ON t.company_id = e.company_id AND t.id = e.transaction_id
           WHERE e.company_id = $1 AND e.expense_date BETWEEN $2::date AND $3::date
             AND NOT EXISTS (SELECT 1 FROM active_director_loan_repayment r WHERE r.company_id = e.company_id AND r.transaction_id = e.transaction_id)
             AND NOT EXISTS (SELECT 1 FROM active_director_loan_advance a WHERE a.company_id = e.company_id AND a.transaction_id = e.transaction_id)
             AND NOT EXISTS (SELECT 1 FROM active_invoice_payment_match m WHERE m.company_id = e.company_id AND m.transaction_id = e.transaction_id)
           UNION ALL
           SELECT p.id, 'personal-expense'::text AS source_kind,
             p.supplier AS label,
             p.expense_date::text, p.currency, p.minor_units::text,
             p.vat_rate_id, p.net_minor_units::text, p.vat_minor_units::text, p.reverse_charge_vat_minor_units::text,
             p.vat_rate_code, p.vat_rate_name, p.vat_rate_percentage, p.vat_treatment, p.vat_recoverable
           FROM personal_expense p
           WHERE p.company_id = $1 AND p.expense_date BETWEEN $2::date AND $3::date
             AND NOT EXISTS (SELECT 1 FROM personal_expense_reversal r WHERE r.company_id = p.company_id AND r.expense_id = p.id)
           ORDER BY 4, 1`,
          parameters(companyId, period),
        );

        const pendingCount = await pendingReviewCount(client, companyId, period, syncedProviders);
        await client.query("COMMIT");
        snapshot = {
          countryCode: company.country_code,
          vatRegistered: company.vat_registered,
          vatEffectiveFrom: company.vat_effective_from,
          invoices: invoices.rows,
          creditNotes: creditNotes.rows.map((row) => ({
            ...row,
            terms: row.terms.currency ? row.terms : { ...row.terms, currency: row.currency },
          })),
          expenses: expenses.rows,
          pendingCount,
        };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }

      // Collect non-GBP ECB-backed dates outside the DB transaction so ECB rate fetches never hold a snapshot
      // and non-ECB currencies (such as KWD) do not trigger futile refreshes.
      const fxDates: string[] = [];
      for (const row of snapshot.invoices) {
        const currency = invoiceCurrency(row.terms);
        if (currency !== "GBP" && isEcbBackedCurrency(currency) && invoiceTaxSummary(row.terms)) {
          fxDates.push(row.terms.issueDate);
        }
      }
      for (const row of snapshot.creditNotes) {
        const currency = invoiceCurrency(row.terms);
        if (currency !== "GBP" && isEcbBackedCurrency(currency) && invoiceTaxSummary(row.terms)) {
          fxDates.push(row.issue_date);
        }
      }

      for (const row of snapshot.expenses) {
        if (row.currency !== "GBP" && isEcbBackedCurrency(row.currency) && row.vat_rate_id) {
          fxDates.push(row.expense_date);
        }
      }
      fxDates.sort();

      let fxTable = createFxRateTable([]);
      const firstDate = fxDates[0];
      const lastDate = fxDates.at(-1);
      if (firstDate && lastDate) {
        const from = new Date(`${firstDate}T00:00:00Z`);
        from.setUTCDate(from.getUTCDate() - MAX_RATE_AGE_DAYS);
        const rates = await readRates(
          database,
          from.getUTCFullYear() < 1 ? "0001-01-01" : from.toISOString().slice(0, 10),
          lastDate,
        );
        fxTable = createFxRateTable(rates);
      }

      function convertToGbp(
        amount: Money,
        date: string,
      ): { gbp: Money<"GBP">; fxRateDate?: string } | null {
        if (amount.currency === "GBP") {
          return { gbp: amount as Money<"GBP"> };
        }
        if (amount.minorUnits === 0n) {
          return { gbp: createMoney(0n, "GBP") };
        }
        const converted = tryConvertMoney(fxTable, amount, "GBP", date, {
          maxAgeDays: MAX_RATE_AGE_DAYS,
          pivotCurrencies: ["EUR"],
        });
        if (!converted) return null;
        return {
          gbp: converted.converted,
          fxRateDate: converted.resolution.effectiveDate,
        };
      }

      const vatEntries: UkVatReturnEntry[] = [];
      const auditEntries: VatReturnAuditEntry[] = [];
      const unratedItems: VatReturnUnratedItem[] = [];
      const missingFxItems: VatReturnMissingFxItem[] = [];

      // Distinct historical snapshots that share a rate ID (e.g. after a schedule display-name
      // rename or recoverability change) get separate internal aggregation IDs for the period
      // calculator while preserving the original rate ID in audit rows.
      const rateVariantsById = new Map<string, Map<string, TaxRate>>();
      const usedCalculatorRateIds = new Set<string>();
      function resolveCalculatorRate(rate: TaxRate): TaxRate {
        const fingerprint = JSON.stringify([
          rate.code,
          rate.name,
          rate.percentage,
          rate.treatment,
          rate.recoverable,
        ]);
        let variants = rateVariantsById.get(rate.id);
        if (!variants) {
          variants = new Map();
          rateVariantsById.set(rate.id, variants);
        }
        const existing = variants.get(fingerprint);
        if (existing) return existing;
        let candidateId = rate.id;
        let suffix = variants.size + 1;
        while (usedCalculatorRateIds.has(candidateId)) {
          candidateId = `${rate.id}#v${suffix}`;
          suffix += 1;
        }
        usedCalculatorRateIds.add(candidateId);
        const resolved =
          candidateId === rate.id
            ? rate
            : createTaxRate({
                id: candidateId,
                code: rate.code,
                name: rate.name,
                percentage: rate.percentage,
                treatment: rate.treatment,
                recoverable: rate.recoverable,
              });
        variants.set(fingerprint, resolved);
        return resolved;
      }

      for (const row of snapshot.invoices) {
        const currency = invoiceCurrency(row.terms);
        const summary = invoiceTaxSummary(row.terms);
        if (!summary) {
          unratedItems.push({
            sourceKind: "invoice",
            id: row.id,
            label: row.number,
            date: row.terms.issueDate,
            amount: serializeMoney(parseMoney(row.terms.amount, currency)),
          });
          continue;
        }
        const buyerCountry = resolveAddressCountryCode(row.terms.buyer?.country);
        const isOverseasCustomer = Boolean(row.terms.buyer?.country) && buyerCountry !== "GB";

        let invoiceMissingFx = false;
        const pendingVat: UkVatReturnEntry[] = [];
        const pendingAudit: VatReturnAuditEntry[] = [];

        for (const group of summary.byRate) {
          // Use the immutable TaxRate snapshot persisted on the invoice rather than active schedule lookup.
          const ukRate = group.rate;
          const netGbp = convertToGbp(group.net, row.terms.issueDate);
          const vatGbp = convertToGbp(group.tax, row.terms.issueDate);
          const rcGbp = convertToGbp(group.reverseChargeTax, row.terms.issueDate);
          if (!netGbp || !vatGbp || !rcGbp) {
            invoiceMissingFx = true;
            break;
          }
          const b2bExportedService = ukRate.treatment === "outside-scope" && isOverseasCustomer;
          const entryId = `inv:${row.id}:${ukRate.id}`;
          pendingVat.push({
            id: entryId,
            date: row.terms.issueDate,
            direction: "sale",
            rate: resolveCalculatorRate(ukRate),
            net: netGbp.gbp,
            tax: vatGbp.gbp,
            ...(rcGbp.gbp.minorUnits > 0n ? { reverseChargeTax: rcGbp.gbp } : {}),
            ...(b2bExportedService ? { b2bExportedService: true } : {}),
          });
          pendingAudit.push({
            id: entryId,
            sourceKind: "invoice",
            sourceId: row.id,
            label: row.number,
            date: row.terms.issueDate,
            direction: "sale",
            rateId: ukRate.id,
            rateName: ukRate.name,
            treatment: ukRate.treatment,
            originalCurrency: currency,
            netGbp: serializeMoney(netGbp.gbp),
            vatGbp: serializeMoney(vatGbp.gbp),
            reverseChargeVatGbp: serializeMoney(rcGbp.gbp),
            ...(b2bExportedService ? { b2bExportedService: true } : {}),
            ...(netGbp.fxRateDate ? { fxRateDate: netGbp.fxRateDate } : {}),
          });
        }
        if (invoiceMissingFx) {
          missingFxItems.push({
            sourceKind: "invoice",
            id: row.id,
            label: row.number,
            date: row.terms.issueDate,
            currency,
          });
        } else {
          vatEntries.push(...pendingVat);
          auditEntries.push(...pendingAudit);
        }
      }

      for (const row of snapshot.creditNotes) {
        const currency = invoiceCurrency(row.terms);
        const summary = invoiceTaxSummary(row.terms);
        if (!summary) {
          unratedItems.push({
            sourceKind: "credit-note",
            id: row.invoice_id,
            label: row.number,
            date: row.issue_date,
            amount: serializeMoney(negateMoney(parseMoney(row.terms.amount, currency))),
          });
          continue;
        }
        const buyerCountry = resolveAddressCountryCode(row.terms.buyer?.country);
        const isOverseasCustomer = Boolean(row.terms.buyer?.country) && buyerCountry !== "GB";

        let creditNoteMissingFx = false;
        const pendingVat: UkVatReturnEntry[] = [];
        const pendingAudit: VatReturnAuditEntry[] = [];

        for (const group of summary.byRate) {
          // Use the immutable TaxRate snapshot persisted on the credit note rather than active schedule lookup.
          const ukRate = group.rate;
          const netGbp = convertToGbp(group.net, row.issue_date);
          const vatGbp = convertToGbp(group.tax, row.issue_date);
          const rcGbp = convertToGbp(group.reverseChargeTax, row.issue_date);
          if (!netGbp || !vatGbp || !rcGbp) {
            creditNoteMissingFx = true;
            break;
          }
          const negatedNet = negateMoney(netGbp.gbp) as Money<"GBP">;
          const negatedVat = negateMoney(vatGbp.gbp) as Money<"GBP">;
          const negatedRc = negateMoney(rcGbp.gbp) as Money<"GBP">;
          const b2bExportedService = ukRate.treatment === "outside-scope" && isOverseasCustomer;
          const entryId = `cn:${row.id}:${ukRate.id}`;
          pendingVat.push({
            id: entryId,
            date: row.issue_date,
            direction: "sale",
            rate: resolveCalculatorRate(ukRate),
            net: negatedNet,
            tax: negatedVat,
            ...(negatedRc.minorUnits !== 0n ? { reverseChargeTax: negatedRc } : {}),
            ...(b2bExportedService ? { b2bExportedService: true } : {}),
          });
          pendingAudit.push({
            id: entryId,
            sourceKind: "credit-note",
            sourceId: row.invoice_id,
            label: row.number,
            date: row.issue_date,
            direction: "sale",
            rateId: ukRate.id,
            rateName: ukRate.name,
            treatment: ukRate.treatment,
            originalCurrency: currency,
            netGbp: serializeMoney(negatedNet),
            vatGbp: serializeMoney(negatedVat),
            reverseChargeVatGbp: serializeMoney(negatedRc),
            ...(b2bExportedService ? { b2bExportedService: true } : {}),
            ...(netGbp.fxRateDate ? { fxRateDate: netGbp.fxRateDate } : {}),
          });
        }
        if (creditNoteMissingFx) {
          missingFxItems.push({
            sourceKind: "credit-note",
            id: row.invoice_id,
            label: row.number,
            date: row.issue_date,
            currency,
          });
        } else {
          vatEntries.push(...pendingVat);
          auditEntries.push(...pendingAudit);
        }
      }

      for (const row of snapshot.expenses) {
        if (
          !row.vat_rate_id ||
          row.net_minor_units === null ||
          row.vat_minor_units === null ||
          row.reverse_charge_vat_minor_units === null ||
          !row.vat_rate_code ||
          !row.vat_rate_name ||
          row.vat_rate_percentage === null ||
          !row.vat_treatment ||
          row.vat_recoverable === null
        ) {
          unratedItems.push({
            sourceKind: row.source_kind,
            id: row.id,
            label: row.label,
            date: row.expense_date,
            amount: { currency: row.currency, minorUnits: row.minor_units },
          });
          continue;
        }
        const ukRate = createTaxRate({
          id: row.vat_rate_id,
          code: row.vat_rate_code,
          name: row.vat_rate_name,
          percentage: row.vat_rate_percentage,
          treatment: row.vat_treatment,
          recoverable: row.vat_recoverable,
        });

        const netOrig = createMoney(BigInt(row.net_minor_units), row.currency);
        const vatOrig = createMoney(BigInt(row.vat_minor_units), row.currency);
        const rcOrig = createMoney(BigInt(row.reverse_charge_vat_minor_units), row.currency);
        const netGbp = convertToGbp(netOrig, row.expense_date);
        const vatGbp = convertToGbp(vatOrig, row.expense_date);
        const rcGbp = convertToGbp(rcOrig, row.expense_date);
        if (!netGbp || !vatGbp || !rcGbp) {
          missingFxItems.push({
            sourceKind: row.source_kind,
            id: row.id,
            label: row.label,
            date: row.expense_date,
            currency: row.currency,
          });
          continue;
        }

        const entryId = `${row.source_kind === "personal-expense" ? "pers" : "exp"}:${row.id}`;
        vatEntries.push({
          id: entryId,
          date: row.expense_date,
          direction: "purchase",
          rate: resolveCalculatorRate(ukRate),
          net: netGbp.gbp,
          tax: vatGbp.gbp,
          ...(rcGbp.gbp.minorUnits > 0n ? { reverseChargeTax: rcGbp.gbp } : {}),
        });
        auditEntries.push({
          id: entryId,
          sourceKind: row.source_kind,
          sourceId: row.id,
          label: row.label,
          date: row.expense_date,
          direction: "purchase",
          rateId: ukRate.id,
          rateName: ukRate.name,
          treatment: ukRate.treatment,
          originalCurrency: row.currency,
          netGbp: serializeMoney(netGbp.gbp),
          vatGbp: serializeMoney(vatGbp.gbp),
          reverseChargeVatGbp: serializeMoney(rcGbp.gbp),
          ...(netGbp.fxRateDate ? { fxRateDate: netGbp.fxRateDate } : {}),
        });
      }

      const calculated = calculateUkVatReturn(vatEntries, period);
      return {
        period,
        countryCode: snapshot.countryCode,
        vatRegistered: snapshot.vatRegistered,
        vatEffectiveFrom: snapshot.vatEffectiveFrom,
        boxes: {
          box1VatDueSales: serializeMoney(calculated.boxes.box1VatDueSales),
          box2VatDueAcquisitions: serializeMoney(calculated.boxes.box2VatDueAcquisitions),
          box3TotalVatDue: serializeMoney(calculated.boxes.box3TotalVatDue),
          box4VatReclaimedCurrPeriod: serializeMoney(calculated.boxes.box4VatReclaimedCurrPeriod),
          box5NetVatDue: serializeMoney(calculated.boxes.box5NetVatDue),
          box6TotalValueSalesExVat: calculated.boxes.box6TotalValueSalesExVat.toString(),
          box7TotalValuePurchasesExVat: calculated.boxes.box7TotalValuePurchasesExVat.toString(),
          box8TotalValueGoodsSuppliedExVat:
            calculated.boxes.box8TotalValueGoodsSuppliedExVat.toString(),
          box9TotalAcquisitionsExVat: calculated.boxes.box9TotalAcquisitionsExVat.toString(),
        },
        netVatSigned: serializeMoney(calculated.netVatSigned),
        direction: calculated.direction,
        exactNetTotals: {
          box6SalesNet: serializeMoney(calculated.exactNetTotals.box6SalesNet),
          box7PurchasesNet: serializeMoney(calculated.exactNetTotals.box7PurchasesNet),
          box8EuNiGoodsSuppliedNet: serializeMoney(
            calculated.exactNetTotals.box8EuNiGoodsSuppliedNet,
          ),
          box9EuNiAcquisitionsNet: serializeMoney(
            calculated.exactNetTotals.box9EuNiAcquisitionsNet,
          ),
          outsideScopeSalesNet: serializeMoney(calculated.exactNetTotals.outsideScopeSalesNet),
          outsideScopePurchasesNet: serializeMoney(
            calculated.exactNetTotals.outsideScopePurchasesNet,
          ),
          nonRecoverableInputVat: serializeMoney(calculated.exactNetTotals.nonRecoverableInputVat),
        },
        entries: auditEntries,
        unratedItems,
        missingFxItems,
        pendingReviewCount: snapshot.pendingCount,
      };
    },
  };
}
