import { t } from "@/i18n/server";
import "server-only";
import type { CountryPackRegistry } from "@ambial/core/country";
import type { SerializedMoney } from "@ambial/core/money";
import type { Pool } from "pg";
import { isFeatureAccessible } from "../../lib/company-capabilities";
import { countryPackRegistry } from "../../lib/country-packs";
import type {
  PreviewDirectorLoanRepaymentInput,
  RecordDirectorLoanRepaymentInput,
} from "../../lib/loan-repayments";
import type { DirectorLoanTotals } from "../../lib/reports";
import { readCompanyCapabilitiesInTx } from "../company-capabilities";
import { companyReadOnly, companyWrite } from "../company-transaction";
import { syncedBankProvidersFromRegistry } from "../bank-sync/registry";
import type { BankConnectorRegistryMap } from "../bank-sync/types";
import { DirectorLoanError } from "./error";
import { recordDirectorLoans, type RecordDirectorLoanInput } from "./record";
import { previewDirectorLoanRepayment, recordDirectorLoanRepayment } from "./repayment";
import { readLoanReport } from "./report";
import {
  reverseDirectorLoanAdvance,
  reverseDirectorLoanRepayment,
  type ReverseDirectorLoanInput,
} from "./reverse";

export { DirectorLoanError } from "./error";

export type { RecordDirectorLoanInput } from "./record";
export type { ReverseDirectorLoanInput } from "./reverse";

export function directorLoanStore(
  database: Pool,
  registry: CountryPackRegistry = countryPackRegistry,
  connectorRegistry?: BankConnectorRegistryMap,
) {
  const syncedProviders = syncedBankProvidersFromRegistry(connectorRegistry);
  const unavailable = () => new DirectorLoanError("not-found", t("server.companyUnavailable"));
  const forbidden = () => new DirectorLoanError("validation", t("server.insufficientPermission"));
  const readOnly = companyReadOnly(database, unavailable);
  const write = companyWrite(database, unavailable, forbidden);

  async function listDirectorLoanTotals(
    userId: string,
    companyId: string,
    asOf: string,
  ): Promise<DirectorLoanTotals[]> {
    return readOnly(
      userId,
      companyId,
      async (client) => (await readLoanReport(client, companyId, asOf, false)).totals,
    );
  }
  return {
    listDirectorLoanTotals,
    loadDirectorLoanReport(userId: string, companyId: string, asOf: string) {
      return readOnly(userId, companyId, async (client) => {
        const capabilities = await readCompanyCapabilitiesInTx(client, userId, companyId, registry);
        if (!capabilities || !isFeatureAccessible(capabilities.directorLoans.report)) {
          throw new DirectorLoanError("not-found", t("server.companyUnavailable"));
        }
        return readLoanReport(client, companyId, asOf, true);
      });
    },
    async recordDirectorLoan(userId: string, companyId: string, input: RecordDirectorLoanInput) {
      return write(userId, companyId, "bookkeeping.write", (client) =>
        recordDirectorLoans(client, userId, companyId, [input], registry, syncedProviders),
      );
    },
    async recordDirectorLoans(userId: string, companyId: string, items: RecordDirectorLoanInput[]) {
      return write(userId, companyId, "bookkeeping.write", (client) =>
        recordDirectorLoans(client, userId, companyId, items, registry, syncedProviders),
      );
    },
    async previewDirectorLoanRepayment(
      userId: string,
      companyId: string,
      input: PreviewDirectorLoanRepaymentInput,
    ) {
      return readOnly(userId, companyId, (client) =>
        previewDirectorLoanRepayment(client, userId, companyId, input, registry, syncedProviders),
      );
    },
    async recordDirectorLoanRepayment(
      userId: string,
      companyId: string,
      input: RecordDirectorLoanRepaymentInput,
    ) {
      return write(userId, companyId, "bookkeeping.write", (client) =>
        recordDirectorLoanRepayment(client, userId, companyId, input, registry, syncedProviders),
      );
    },
    async reverseDirectorLoanAdvance(
      userId: string,
      companyId: string,
      input: ReverseDirectorLoanInput,
    ) {
      return write(userId, companyId, "bookkeeping.write", (client) =>
        reverseDirectorLoanAdvance(client, userId, companyId, input),
      );
    },
    async reverseDirectorLoanRepayment(
      userId: string,
      companyId: string,
      input: ReverseDirectorLoanInput,
    ) {
      return write(userId, companyId, "bookkeeping.write", (client) =>
        reverseDirectorLoanRepayment(client, userId, companyId, input),
      );
    },
    async listDirectorLoanBalances(
      userId: string,
      companyId: string,
      asOf: string,
    ): Promise<SerializedMoney[]> {
      return (await listDirectorLoanTotals(userId, companyId, asOf)).map((row) => row.owed);
    },
  };
}
