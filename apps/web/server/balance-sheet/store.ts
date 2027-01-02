import "server-only";

import type { Currency, SerializedMoney } from "@ambial/core/money";
import { balanceSheet, type BalanceEvent } from "@ambial/core/reporting";
import type { Pool, PoolClient } from "pg";
import { t } from "@/i18n/server";
import { isAppCurrency } from "../../lib/currencies";
import { isValidDateRange } from "../../lib/date-range";
import type { BalanceSheetIssue, BalanceSheetResult } from "../../lib/reports";
import { syncedBankProvidersFromRegistry } from "../bank-sync/registry";
import type { BankConnectorRegistryMap } from "../bank-sync/types";
import { InvoiceStoreError } from "../invoice-store";
import { loadEcbRates } from "../reporting/fx";
import { cashValuation } from "./cash-valuation";
import { bankEvent, checkStatementHistory, openingWalletId } from "./evidence";
import { balanceSheetRecords, type BankRow, type SyncedWalletBalanceRow } from "./queries";

export async function queryBalanceSheetSnapshot(
  client: PoolClient,
  companyId: string,
  asOf: string,
  syncedProviders: readonly string[] = syncedBankProvidersFromRegistry(),
): Promise<{
  result: BalanceSheetResult;
  bank: BankRow[];
  syncedBalances: SyncedWalletBalanceRow[];
}> {
  const records = await balanceSheetRecords(client, companyId, asOf, syncedProviders);
  const issues = new Set<BalanceSheetIssue>();
  const currencies = new Set<Currency>(records.bank.map((row) => row.evidence.amount.currency));
  const events: BalanceEvent[] = [];
  const invoiceAmounts = new Map<string, SerializedMoney>();
  const invoiceCustomers = new Map<string, string>();
  const customerKey = (buyerId: string | null | undefined, name: string) =>
    buyerId?.trim() ? `buyer:${buyerId.trim()}` : `name:${name.trim().toLowerCase()}`;
  for (const row of records.invoices) {
    const amount: SerializedMoney = { currency: row.currency, minorUnits: row.gross_minor_units };
    const taxMinor = BigInt(row.tax_minor_units);
    const customerId = customerKey(row.terms.buyer?.id, row.terms.customer);
    currencies.add(amount.currency);
    invoiceAmounts.set(row.id, amount);
    invoiceCustomers.set(row.id, customerId);
    if (!row.terms.issuedAt || (row.terms.payment && !row.transaction_id)) {
      issues.add("unsupported");
    }
    events.push({
      kind: "invoice",
      amount,
      ...(taxMinor > 0n
        ? { taxAmount: { currency: row.currency, minorUnits: row.tax_minor_units } }
        : {}),
      customerId,
      source: { kind: "invoice", id: row.id, label: row.number, date: row.terms.issueDate },
    });
  }
  for (const row of records.creditNotes) {
    const amount = { currency: row.currency, minorUnits: row.gross_minor_units };
    const taxAmount =
      BigInt(row.tax_minor_units) > 0n
        ? { currency: row.currency, minorUnits: row.tax_minor_units }
        : undefined;
    currencies.add(row.currency);
    events.push({
      kind: "credit-note",
      amount,
      ...(taxAmount ? { taxAmount } : {}),
      customerId: invoiceCustomers.get(row.invoice_id) ?? customerKey(row.buyer_id, row.customer),
      source: { kind: "invoice", id: row.invoice_id, label: row.number, date: row.issue_date },
    });
  }
  for (const row of records.personal) {
    const amount = { currency: row.currency, minorUnits: row.minor_units };
    const taxAmount =
      row.vat_minor_units && BigInt(row.vat_minor_units) > 0n
        ? { currency: row.currency, minorUnits: row.vat_minor_units }
        : undefined;
    currencies.add(row.currency);
    events.push({
      kind: "personal-expense",
      amount,
      ...(taxAmount ? { taxAmount } : {}),
      payerId: row.party_id,
      source: {
        kind: "personal-expense",
        id: row.id,
        label: row.supplier,
        date: row.expense_date,
      },
    });
  }
  for (const row of records.openingBalances) {
    currencies.add(row.currency);
    const minor = BigInt(row.minor_units);
    if (minor === 0n) continue;
    const amount = {
      currency: row.currency,
      minorUnits: (minor < 0n ? -minor : minor).toString(),
    };
    if (row.account_kind === "wallet") {
      events.push({
        kind: minor > 0n ? "opening-cash" : "opening-overdraft",
        amount,
        walletId: openingWalletId(row),
        source: {
          kind: "opening-balance",
          id: row.id,
          label: `Opening balance · ${row.account}`,
          date: row.as_of_date,
        },
      });
    } else {
      events.push({
        kind: minor > 0n ? "opening-director-payable" : "opening-director-receivable",
        amount,
        payerId: row.party_id ?? undefined,
        source: {
          kind: "opening-balance",
          id: row.id,
          label: "Opening director’s loan balance",
          date: row.as_of_date,
        },
      });
    }
  }
  checkStatementHistory(
    records.bank,
    issues,
    records.openingBalances,
    records.syncedBalances,
    syncedProviders,
  );
  for (const row of records.bank) {
    const event = bankEvent(row, invoiceAmounts, issues, invoiceCustomers, syncedProviders);
    if (event) events.push(event);
  }
  if (currencies.size > 1) issues.add("multiple-currencies");
  const orderedCurrencies = [...currencies].sort();
  const currency = orderedCurrencies[0];
  const result: BalanceSheetResult = {
    currencies: orderedCurrencies,
    issues: [...issues],
    lines: !issues.size && currency && events.length ? balanceSheet(events, currency) : [],
  };
  return { result, bank: records.bank, syncedBalances: records.syncedBalances };
}

export function balanceSheetStore(
  database: Pool,
  readRates = loadEcbRates,
  registry?: BankConnectorRegistryMap,
) {
  const syncedProviders = syncedBankProvidersFromRegistry(registry);
  return {
    async loadBalanceSheet(
      userId: string,
      companyId: string,
      asOf: string,
    ): Promise<BalanceSheetResult> {
      const client = await database.connect();
      let snapshot: {
        result: BalanceSheetResult;
        bank: BankRow[];
        syncedBalances: SyncedWalletBalanceRow[];
        reportingCurrency: Currency;
      };
      try {
        // REPEATABLE READ guarantees a single consistent snapshot across bank, invoice, personal, and opening tables.
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const membership = await client.query<{ reporting_currency: Currency }>(
          `SELECT c.reporting_currency
           FROM company_member m
           JOIN company c ON c.id = m.company_id
           WHERE m.company_id = $1 AND m.user_id = $2`,
          [companyId, userId],
        );
        const company = membership.rows[0];
        if (!company) throw new InvoiceStoreError("not-found", t("server.companyUnavailable"));
        if (!isValidDateRange({ from: asOf, to: asOf }, "9999-12-31")) {
          throw new InvoiceStoreError("validation", t("server.dateRangeInvalid"));
        }
        const computed = await queryBalanceSheetSnapshot(client, companyId, asOf, syncedProviders);
        await client.query("COMMIT");
        snapshot = { ...computed, reportingCurrency: company.reporting_currency };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      // Run ECB rate lookup outside the DB transaction so network I/O never holds a PostgreSQL snapshot open.
      const reportingCurrency = isAppCurrency(snapshot.reportingCurrency)
        ? snapshot.reportingCurrency
        : null;
      return {
        ...snapshot.result,
        ...(reportingCurrency
          ? {
              cashValuation: await cashValuation(
                snapshot.bank,
                asOf,
                (from, to) => readRates(database, from, to),
                reportingCurrency,
                snapshot.syncedBalances,
                syncedProviders,
              ),
            }
          : {}),
      };
    },
  };
}
