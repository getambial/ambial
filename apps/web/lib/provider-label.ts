import { t } from "@/i18n";

export function statementProviderLabel(provider: string | undefined): string {
  const resolved = provider ?? "revolut";
  switch (resolved) {
    case "revolut":
      return t("reports.cashRevolutProvider");
    case "csv":
      return t("reports.cashCsvProvider");
    case "starling":
      return t("reports.cashStarlingProvider");
    case "enable-banking":
      return t("reports.cashEnableBankingProvider");
    default:
      return resolved;
  }
}

export function statementSourceAttribution(provider: string): string {
  if (provider === "revolut") return t("transactions.importedFromYourRevolutBusinessStatement");
  if (provider === "csv") return t("transactions.importedFromYourCsvStatement");
  return t("transactions.syncedFromBankFeed", { provider: statementProviderLabel(provider) });
}
