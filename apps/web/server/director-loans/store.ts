import { readLoanReport } from "./report";
import { t } from "@/i18n/server";
import "server-only";
import type { CountryPackRegistry } from "@ambial/core/country";
import type { SerializedMoney } from "@ambial/core/money";
import type { Pool } from "pg";
import { hasCompanyPermission, isFeatureAccessible } from "../../lib/company-capabilities";
import { countryPackRegistry } from "../../lib/country-packs";
import type {
  PreviewDirectorLoanRepaymentInput,
  RecordDirectorLoanRepaymentInput,
} from "../../lib/loan-repayments";
import type { DirectorLoanTotals } from "../../lib/reports";
import { readCompanyCapabilitiesInTx } from "../company-capabilities";
import { companyTransaction } from "../company-transaction";
import { DirectorLoanError } from "./error";
import { recordDirectorLoans, type RecordDirectorLoanInput } from "./record";
import { previewDirectorLoanRepayment, recordDirectorLoanRepayment } from "./repayment";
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
) {
  const scoped = companyTransaction(
    database,
    () => new DirectorLoanError("not-found", t("server.companyUnavailable")),
  );
  async function listDirectorLoanTotals(
    userId: string,
    companyId: string,
    asOf: string,
  ): Promise<DirectorLoanTotals[]> {
    return scoped(
      userId,
      companyId,
      async (client) => (await readLoanReport(client, companyId, asOf, false)).totals,
    );
  }
  return {
    listDirectorLoanTotals,
    loadDirectorLoanReport(userId: string, companyId: string, asOf: string) {
      return scoped(userId, companyId, async (client) => {
        const capabilities = await readCompanyCapabilitiesInTx(client, userId, companyId, registry);
        if (!capabilities || !isFeatureAccessible(capabilities.directorLoans.report)) {
          throw new DirectorLoanError("not-found", t("server.companyUnavailable"));
        }
        return readLoanReport(client, companyId, asOf, true);
      });
    },
    async recordDirectorLoan(userId: string, companyId: string, input: RecordDirectorLoanInput) {
      return scoped(userId, companyId, (client, role) => {
        if (!hasCompanyPermission(role, "bookkeeping.write")) {
          throw new DirectorLoanError("validation", t("server.insufficientPermission"));
        }
        return recordDirectorLoans(client, userId, companyId, [input], registry);
      });
    },
    async recordDirectorLoans(userId: string, companyId: string, items: RecordDirectorLoanInput[]) {
      return scoped(userId, companyId, (client, role) => {
        if (!hasCompanyPermission(role, "bookkeeping.write")) {
          throw new DirectorLoanError("validation", t("server.insufficientPermission"));
        }
        return recordDirectorLoans(client, userId, companyId, items, registry);
      });
    },
    async previewDirectorLoanRepayment(
      userId: string,
      companyId: string,
      input: PreviewDirectorLoanRepaymentInput,
    ) {
      return scoped(userId, companyId, (client) =>
        previewDirectorLoanRepayment(client, userId, companyId, input, registry),
      );
    },
    async recordDirectorLoanRepayment(
      userId: string,
      companyId: string,
      input: RecordDirectorLoanRepaymentInput,
    ) {
      return scoped(userId, companyId, (client, role) => {
        if (!hasCompanyPermission(role, "bookkeeping.write")) {
          throw new DirectorLoanError("validation", t("server.insufficientPermission"));
        }
        return recordDirectorLoanRepayment(client, userId, companyId, input, registry);
      });
    },
    async reverseDirectorLoanAdvance(
      userId: string,
      companyId: string,
      input: ReverseDirectorLoanInput,
    ) {
      return scoped(userId, companyId, (client, role) => {
        if (!hasCompanyPermission(role, "bookkeeping.write")) {
          throw new DirectorLoanError("validation", t("server.insufficientPermission"));
        }
        return reverseDirectorLoanAdvance(client, userId, companyId, input);
      });
    },
    async reverseDirectorLoanRepayment(
      userId: string,
      companyId: string,
      input: ReverseDirectorLoanInput,
    ) {
      return scoped(userId, companyId, (client, role) => {
        if (!hasCompanyPermission(role, "bookkeeping.write")) {
          throw new DirectorLoanError("validation", t("server.insufficientPermission"));
        }
        return reverseDirectorLoanRepayment(client, userId, companyId, input);
      });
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
