import { t } from "@/i18n";
export const bankDetailFields = [
  {
    key: "accountHolder",
    label: t("invoices.accountHolder"),
    placeholder: t("invoices.northStreetStudioLtd"),
  },
  { key: "bankName", label: t("invoices.bankName"), placeholder: t("invoices.exampleBank") },
  { key: "sortCode", label: t("invoices.sortCode"), placeholder: "12-34-56" },
  { key: "accountNumber", label: t("invoices.accountNumber"), placeholder: "00123456" },
  { key: "iban", label: t("invoices.iban"), placeholder: "GB66 EXAM 1234 5600 1234 56" },
  { key: "bic", label: t("invoices.bicSwift"), placeholder: "EXAMGB2L" },
] as const;
