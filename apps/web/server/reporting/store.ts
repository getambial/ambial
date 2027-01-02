import "server-only";

import type { Currency } from "@ambial/core/money";
import { reportPerformance } from "@ambial/core/reporting";
import type { Pool, PoolClient } from "pg";
import { t } from "@/i18n/server";
import { isAppCurrency } from "../../lib/currencies";
import { isValidDateRange } from "../../lib/date-range";
import type { ApprovedExpense } from "../../lib/expenses";
import type { ProfitAndLossReport, ReportOverview, ReportPeriod } from "../../lib/reports";
import { syncedBankProvidersFromRegistry } from "../bank-sync/registry";
import type { BankConnectorRegistryMap } from "../bank-sync/types";
import { InvoiceStoreError } from "../invoice-store";
import { loadEcbRates } from "./fx";
import { overview, spendingByCategory } from "./overview";
import { reportingValuation } from "./sterling-valuation";
import {
  economicExpenses,
  type ExpenseSource,
  type InvoiceSource,
  monthlyExpenses,
  monthlySales,
  parameters,
  pendingReviewCount,
} from "./queries";
import { walletObservations } from "./wallets";

export async function queryProfitAndLossSnapshot(
  client: PoolClient,
  companyId: string,
  period: ReportPeriod,
  syncedProviders?: readonly string[],
): Promise<Omit<ProfitAndLossReport, "valuation">> {
  const invoices = await client.query<InvoiceSource>(
    `SELECT i.id, i.number, i.terms->>'issueDate' AS date, i.currency,
       i.net_minor_units::text AS net_minor_units
     FROM invoice i WHERE i.company_id = $1 AND i.number IS NOT NULL AND i.terms->>'issueDate' BETWEEN $2 AND $3
       AND NOT EXISTS (SELECT 1 FROM invoice_void v WHERE v.company_id = i.company_id AND v.invoice_id = i.id)
     ORDER BY 3 DESC, i.id`,
    parameters(companyId, period),
  );
  const creditNotes = await client.query<{
    invoice_id: string;
    number: string;
    date: string;
    currency: Currency;
    net_minor_units: string;
  }>(
    `SELECT cn.invoice_id, cn.number, cn.issue_date::text AS date, cn.currency, cn.net_minor_units::text
     FROM invoice_credit_note cn
     WHERE cn.company_id = $1 AND cn.issue_date BETWEEN $2::date AND $3::date
     ORDER BY cn.issue_date DESC, cn.id`,
    parameters(companyId, period),
  );
  const directIncome = await client.query<{
    transaction_id: string;
    description: string;
    note: string | null;
    date: string;
    currency: Currency;
    minor_units: string;
  }>(
    `SELECT transaction_id, description, note, treatment_date::text AS date, currency, minor_units
     FROM active_statement_treatment
     WHERE company_id = $1 AND kind = 'other-income' AND treatment_date BETWEEN $2::date AND $3::date
     UNION ALL
     SELECT sp.transaction_id, ('Stripe sales · ' || sp.payout_id) AS description,
            NULL::text AS note, t.completed_date::text AS date, sp.currency,
            (sp.gross_sales_minor_units - sp.refunds_minor_units)::text AS minor_units
     FROM active_stripe_payout_match sp
     JOIN statement_transaction t ON t.company_id = sp.company_id AND t.id = sp.transaction_id
     WHERE sp.company_id = $1 AND t.completed_date BETWEEN $2::date AND $3::date
     ORDER BY 4 DESC, 1`,
    parameters(companyId, period),
  );
  const expenses = await client.query<ExpenseSource>(
    `${economicExpenses}
     SELECT transaction_id, personal_expense_id, description, expense_description, date::text, category, category_name, currency, minor_units::text
     FROM expenses ORDER BY date DESC, transaction_id`,
    parameters(companyId, period),
  );
  const currencies = await client.query<{ currency: Currency }>(
    "SELECT DISTINCT currency FROM statement_transaction WHERE company_id = $1 AND completed_date BETWEEN $2::date AND $3::date ORDER BY currency",
    parameters(companyId, period),
  );
  const issuedInvoices = [
    ...invoices.rows.map((row) => ({
      id: row.id,
      number: row.number,
      date: row.date,
      amount: { currency: row.currency, minorUnits: row.net_minor_units },
    })),
    ...creditNotes.rows.map((row) => ({
      id: row.invoice_id,
      number: row.number,
      date: row.date,
      amount: { currency: row.currency, minorUnits: (-BigInt(row.net_minor_units)).toString() },
    })),
  ].sort((a, b) => b.date.localeCompare(a.date) || a.number.localeCompare(b.number));
  const otherIncome = directIncome.rows.map((row) => ({
    id: row.transaction_id,
    description: row.description,
    ...(row.note ? { note: row.note } : {}),
    date: row.date,
    amount: { currency: row.currency, minorUnits: row.minor_units },
  }));
  const approvedTransactions: ApprovedExpense[] = expenses.rows.map((row) => ({
    transactionId: row.transaction_id,
    ...(row.personal_expense_id ? { personalExpenseId: row.personal_expense_id } : {}),
    description: row.description,
    ...(row.expense_description ? { expenseDescription: row.expense_description } : {}),
    date: row.date,
    category: row.category,
    categoryName: row.category_name,
    amount: { currency: row.currency, minorUnits: row.minor_units },
  }));
  return {
    performance: reportPerformance(
      [...issuedInvoices.map((row) => row.amount), ...otherIncome.map((row) => row.amount)],
      approvedTransactions,
      currencies.rows.map((row) => row.currency),
    ),
    approvedTransactions,
    issuedInvoices,
    ...(otherIncome.length ? { otherIncome } : {}),
    spending: spendingByCategory(
      approvedTransactions.map((row) => ({
        categoryId: row.category,
        categoryName: row.categoryName,
        amount: row.amount,
      })),
    ),
    pendingReviewCount: await pendingReviewCount(client, companyId, period, syncedProviders),
  };
}

export function reportingStore(
  database: Pool,
  readRates = loadEcbRates,
  connectorRegistry?: BankConnectorRegistryMap,
) {
  const syncedProviders = syncedBankProvidersFromRegistry(connectorRegistry);
  async function scoped<T>(
    userId: string,
    companyId: string,
    period: ReportPeriod,
    run: (client: PoolClient, reportingCurrency: Currency) => Promise<T>,
  ): Promise<T> {
    const client = await database.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const membership = await client.query<{ reporting_currency: Currency }>(
        "SELECT c.reporting_currency FROM company_member m JOIN company c ON c.id=m.company_id WHERE m.company_id=$1 AND m.user_id=$2",
        [companyId, userId],
      );
      const company = membership.rows[0];
      if (!company) throw new InvoiceStoreError("not-found", t("server.companyUnavailable"));
      if (!isValidDateRange(period, "9999-12-31"))
        throw new InvoiceStoreError("validation", t("server.dateRangeInvalid"));
      const result = await run(client, company.reporting_currency);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  return {
    loadReportOverview(
      userId: string,
      companyId: string,
      period: ReportPeriod,
    ): Promise<ReportOverview> {
      return scoped(userId, companyId, period, async (client) => {
        const sales = await monthlySales(client, companyId, period);
        const expenses = await monthlyExpenses(client, companyId, period);
        const observations = await walletObservations(client, companyId, period);
        const pendingCount = await pendingReviewCount(client, companyId, period, syncedProviders);
        return overview(period, sales, expenses, observations, pendingCount);
      });
    },
    async loadProfitAndLoss(
      userId: string,
      companyId: string,
      period: ReportPeriod,
    ): Promise<ProfitAndLossReport> {
      const { reportingCurrency, ...report } = await scoped(
        userId,
        companyId,
        period,
        async (client, reportingCurrency) => ({
          reportingCurrency,
          ...(await queryProfitAndLossSnapshot(client, companyId, period, syncedProviders)),
        }),
      );
      const valuation = isAppCurrency(reportingCurrency)
        ? await reportingValuation(report, reportingCurrency, (from, to) =>
            readRates(database, from, to),
          )
        : null;
      return { ...report, valuation };
    },
  };
}
