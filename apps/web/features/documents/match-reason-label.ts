import { t } from "@/i18n";
import type { ReceiptMatchReason } from "@/lib/receipt-matching";

export function matchReasonLabel(reason: ReceiptMatchReason): string {
  switch (reason) {
    case "exact-amount":
      return t("documents.matchReasonExactAmount");
    case "fx-amount-estimate":
      return t("documents.matchReasonFxAmount");
    case "same-date":
      return t("documents.matchReasonSameDate");
    case "nearby-date":
      return t("documents.matchReasonNearbyDate");
    case "reference-match":
      return t("documents.matchReasonReference");
    case "vendor-match":
      return t("documents.matchReasonVendor");
    case "previous-vendor-link":
      return t("documents.matchReasonPreviousVendor");
  }
}
