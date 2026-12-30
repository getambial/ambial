"use client";

import type { Currency } from "@ambial/core/money";

import {
  Button,
  NativeSelect,
  Panel,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TextField,
} from "@/components/ui";
import { t } from "@/i18n";
import type {
  CsvAmountMode,
  CsvColumnMapping,
  CsvDateFormat,
  CsvHeaderInspection,
} from "@/lib/statement-import";

function defaultAccountName(fileName: string): string {
  const stem = fileName
    .replace(/\.csv$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\b20\d{2}\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!stem || stem.length > 50) return "Main account";
  return stem.slice(0, 1).toUpperCase() + stem.slice(1);
}

export function initialCsvMapping(
  fileName: string,
  inspection: CsvHeaderInspection,
  defaultCurrency: Currency = "GBP",
): CsvColumnMapping {
  const s = inspection.suggested;
  return {
    accountName: defaultAccountName(fileName),
    currency: s.currency ?? defaultCurrency,
    dateColumn: s.dateColumn ?? "",
    dateFormat: s.dateFormat ?? "auto",
    descriptionColumn: s.descriptionColumn ?? "",
    referenceColumn: s.referenceColumn ?? "",
    amountMode: s.amountMode ?? "signed",
    amountColumn: s.amountColumn ?? "",
    debitColumn: s.debitColumn ?? "",
    creditColumn: s.creditColumn ?? "",
    balanceColumn: s.balanceColumn ?? "",
  };
}

export function isCsvMappingReady(mapping: CsvColumnMapping): boolean {
  if (!mapping.accountName.trim() || !mapping.dateColumn || !mapping.descriptionColumn) {
    return false;
  }
  if (mapping.amountMode === "signed") return Boolean(mapping.amountColumn);
  return Boolean(mapping.debitColumn && mapping.creditColumn);
}

export function CsvColumnMapper({
  idPrefix,
  inspection,
  mapping,
  pending,
  onChange,
  onPreview,
}: {
  idPrefix: string;
  inspection: CsvHeaderInspection;
  mapping: CsvColumnMapping;
  pending: boolean;
  onChange: <K extends keyof CsvColumnMapping>(key: K, value: CsvColumnMapping[K]) => void;
  onPreview: () => void;
}) {
  return (
    <Panel className="grid gap-5 p-5">
      <div>
        <h2 className="text-section">{t("banking.mapCsvColumns")}</h2>
        <p className="mt-1 text-body text-muted-foreground">{t("banking.mapCsvColumnsHelp")}</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          id={`${idPrefix}-account`}
          label={t("banking.walletName")}
          placeholder={t("banking.walletNamePlaceholder")}
          maxLength={80}
          value={mapping.accountName}
          onChange={(event) => onChange("accountName", event.currentTarget.value)}
        />
        <div className="grid gap-1.5">
          <label htmlFor={`${idPrefix}-currency`} className="text-body font-medium">
            {t("banking.currency")}
          </label>
          <NativeSelect
            id={`${idPrefix}-currency`}
            value={mapping.currency}
            onChange={(event) => onChange("currency", event.currentTarget.value as Currency)}
          >
            <option value="GBP">GBP</option>
            <option value="EUR">EUR</option>
            <option value="USD">USD</option>
          </NativeSelect>
        </div>
        <div className="grid gap-1.5">
          <label htmlFor={`${idPrefix}-date`} className="text-body font-medium">
            {t("banking.dateColumn")}
          </label>
          <NativeSelect
            id={`${idPrefix}-date`}
            value={mapping.dateColumn}
            onChange={(event) => onChange("dateColumn", event.currentTarget.value)}
          >
            <option value="">{t("banking.chooseColumn")}</option>
            {inspection.headers.map((header) => (
              <option key={header} value={header}>
                {header}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="grid gap-1.5">
          <label htmlFor={`${idPrefix}-date-format`} className="text-body font-medium">
            {t("banking.dateFormat")}
          </label>
          <NativeSelect
            id={`${idPrefix}-date-format`}
            value={mapping.dateFormat}
            onChange={(event) => onChange("dateFormat", event.currentTarget.value as CsvDateFormat)}
          >
            <option value="auto">{t("banking.dateFormatAuto")}</option>
            <option value="uk">{t("banking.dateFormatUk")}</option>
            <option value="iso">{t("banking.dateFormatIso")}</option>
            <option value="us">{t("banking.dateFormatUs")}</option>
          </NativeSelect>
        </div>
        <div className="grid gap-1.5">
          <label htmlFor={`${idPrefix}-desc`} className="text-body font-medium">
            {t("banking.descriptionColumn")}
          </label>
          <NativeSelect
            id={`${idPrefix}-desc`}
            value={mapping.descriptionColumn}
            onChange={(event) => onChange("descriptionColumn", event.currentTarget.value)}
          >
            <option value="">{t("banking.chooseColumn")}</option>
            {inspection.headers.map((header) => (
              <option key={header} value={header}>
                {header}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="grid gap-1.5">
          <label htmlFor={`${idPrefix}-ref`} className="text-body font-medium">
            {t("banking.referenceColumnOptional")}
          </label>
          <NativeSelect
            id={`${idPrefix}-ref`}
            value={mapping.referenceColumn ?? ""}
            onChange={(event) => onChange("referenceColumn", event.currentTarget.value)}
          >
            <option value="">{t("banking.notMapped")}</option>
            {inspection.headers.map((header) => (
              <option key={header} value={header}>
                {header}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="grid gap-1.5">
          <label htmlFor={`${idPrefix}-amount-mode`} className="text-body font-medium">
            {t("banking.amountFormat")}
          </label>
          <NativeSelect
            id={`${idPrefix}-amount-mode`}
            value={mapping.amountMode}
            onChange={(event) => onChange("amountMode", event.currentTarget.value as CsvAmountMode)}
          >
            <option value="signed">{t("banking.amountFormatSigned")}</option>
            <option value="split">{t("banking.amountFormatSplit")}</option>
          </NativeSelect>
        </div>
        {mapping.amountMode === "signed" ? (
          <div className="grid gap-1.5">
            <label htmlFor={`${idPrefix}-amount`} className="text-body font-medium">
              {t("banking.amountColumn")}
            </label>
            <NativeSelect
              id={`${idPrefix}-amount`}
              value={mapping.amountColumn ?? ""}
              onChange={(event) => onChange("amountColumn", event.currentTarget.value)}
            >
              <option value="">{t("banking.chooseColumn")}</option>
              {inspection.headers.map((header) => (
                <option key={header} value={header}>
                  {header}
                </option>
              ))}
            </NativeSelect>
          </div>
        ) : (
          <>
            <div className="grid gap-1.5">
              <label htmlFor={`${idPrefix}-debit`} className="text-body font-medium">
                {t("banking.debitColumn")}
              </label>
              <NativeSelect
                id={`${idPrefix}-debit`}
                value={mapping.debitColumn ?? ""}
                onChange={(event) => onChange("debitColumn", event.currentTarget.value)}
              >
                <option value="">{t("banking.chooseColumn")}</option>
                {inspection.headers.map((header) => (
                  <option key={header} value={header}>
                    {header}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div className="grid gap-1.5">
              <label htmlFor={`${idPrefix}-credit`} className="text-body font-medium">
                {t("banking.creditColumn")}
              </label>
              <NativeSelect
                id={`${idPrefix}-credit`}
                value={mapping.creditColumn ?? ""}
                onChange={(event) => onChange("creditColumn", event.currentTarget.value)}
              >
                <option value="">{t("banking.chooseColumn")}</option>
                {inspection.headers.map((header) => (
                  <option key={header} value={header}>
                    {header}
                  </option>
                ))}
              </NativeSelect>
            </div>
          </>
        )}
        <div className="grid gap-1.5 sm:col-span-2">
          <label htmlFor={`${idPrefix}-balance`} className="text-body font-medium">
            {t("banking.balanceColumnOptional")}
          </label>
          <NativeSelect
            id={`${idPrefix}-balance`}
            value={mapping.balanceColumn ?? ""}
            onChange={(event) => onChange("balanceColumn", event.currentTarget.value)}
          >
            <option value="">{t("banking.notMapped")}</option>
            {inspection.headers.map((header) => (
              <option key={header} value={header}>
                {header}
              </option>
            ))}
          </NativeSelect>
          <p className="text-caption text-muted-foreground">{t("banking.balanceColumnHelp")}</p>
        </div>
      </div>
      {inspection.sampleRows.length > 0 ? (
        <div className="grid gap-2">
          <p className="text-caption font-medium text-muted-foreground">
            {t("banking.sampleRowsFromFile")}
          </p>
          <div className="overflow-x-auto rounded-md border border-border">
            <Table aria-label={t("banking.sampleRowsFromFile")}>
              <TableHeader>
                <TableRow>
                  {inspection.headers.map((header) => (
                    <TableHead key={header} className="whitespace-nowrap">
                      {header}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {inspection.sampleRows.map((row) => {
                  const rowKey = row.join("\u0000");
                  return (
                    <TableRow key={rowKey}>
                      {inspection.headers.map((header, colIdx) => (
                        <TableCell
                          key={`${rowKey}-${header}`}
                          className="max-w-[200px] truncate font-mono text-caption"
                        >
                          {row[colIdx] ?? ""}
                        </TableCell>
                      ))}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </div>
      ) : null}
      <div>
        <Button
          type="button"
          variant="primary"
          disabled={!isCsvMappingReady(mapping) || pending}
          loading={pending}
          onClick={onPreview}
        >
          {t("banking.previewStatement")}
        </Button>
      </div>
    </Panel>
  );
}
