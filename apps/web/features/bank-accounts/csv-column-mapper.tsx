"use client";

import { type Currency, isCurrency } from "@ambial/core/money";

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
import { formatCurrencyLabel, nativeCurrencies } from "@/lib/currencies";
import type {
  CsvAmountMode,
  CsvColumnMapping,
  CsvDateFormat,
  CsvDelimiter,
  CsvDetectedDelimiter,
  CsvHeaderInspection,
  CsvNumberFormat,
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

function delimiterDisplayName(delimiter: CsvDetectedDelimiter): string {
  if (delimiter === ";") return t("banking.csvDelimiterSemicolon");
  if (delimiter === "\t") return t("banking.csvDelimiterTab");
  return t("banking.csvDelimiterComma");
}

export function initialCsvMapping(
  fileName: string,
  inspection: CsvHeaderInspection,
  defaultCurrency: Currency = "GBP",
): CsvColumnMapping {
  const s = inspection.suggested;
  // Require explicit currency resolution when the file contains ambiguous or conflicting currency
  // evidence (e.g. "$" or "¥" symbols) instead of silently inheriting the company reporting currency.
  const currency: Currency | "" =
    s.currency ?? (inspection.currencyAmbiguous && !s.currencyColumn ? "" : defaultCurrency);
  return {
    accountName: defaultAccountName(fileName),
    currency,
    currencyColumn: s.currencyColumn ?? "",
    delimiter: s.delimiter ?? "auto",
    numberFormat: s.numberFormat ?? "auto",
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
  if (!mapping.currencyColumn && !isCurrency(mapping.currency)) {
    return false;
  }
  if (mapping.amountMode === "signed") return Boolean(mapping.amountColumn);
  return Boolean(mapping.debitColumn && mapping.creditColumn);
}

const MONETARY_MAPPING_KEYS = new Set<keyof CsvColumnMapping>([
  "amountMode",
  "amountColumn",
  "debitColumn",
  "creditColumn",
  "balanceColumn",
]);

/**
 * Updates a CSV column mapping while re-evaluating inferred currency whenever active monetary
 * columns change. Deliberate user currency selections are preserved separately from automatic
 * suggestions so remapping from e.g. `Converted amount (CAD)` to `Amount ($)` never retains
 * an obsolete inferred currency.
 */
function evaluateActiveMonetaryCurrency(
  next: CsvColumnMapping,
  inspection: CsvHeaderInspection,
  defaultCurrency: Currency,
): { currency: Currency | ""; currencyAmbiguous: boolean } {
  const evidenceMap = inspection.columnCurrencyEvidence;
  const currencyColCurrency = inspection.detectedCurrencyColumnValue;
  if (!evidenceMap) {
    if (currencyColCurrency) {
      return { currency: currencyColCurrency, currencyAmbiguous: false };
    }
    return {
      currency: inspection.currencyAmbiguous ? "" : defaultCurrency,
      currencyAmbiguous: Boolean(inspection.currencyAmbiguous),
    };
  }
  const activeCols = (
    next.amountMode === "split"
      ? [next.debitColumn, next.creditColumn, next.balanceColumn]
      : [next.amountColumn, next.balanceColumn]
  ).filter((col): col is string => Boolean(col));

  const explicitCurrencies = new Set<Currency>();
  let allowedIntersection: Set<Currency> | undefined;
  let hardAmbiguous = false;
  let sawAnyAmbiguous = false;
  for (const col of activeCols) {
    const info = evidenceMap[col];
    if (!info) continue;
    if (info.ambiguous) {
      sawAnyAmbiguous = true;
      if (!info.compatibleCurrencies || info.compatibleCurrencies.length === 0) {
        hardAmbiguous = true;
      }
    }
    if (info.currency) explicitCurrencies.add(info.currency);
    if (info.compatibleCurrencies && info.compatibleCurrencies.length > 0) {
      const colSet = new Set<Currency>(info.compatibleCurrencies);
      if (allowedIntersection === undefined) {
        allowedIntersection = colSet;
      } else {
        const nextAllowed = new Set<Currency>();
        for (const code of allowedIntersection) {
          if (colSet.has(code)) nextAllowed.add(code);
        }
        allowedIntersection = nextAllowed;
      }
    }
  }
  if (hardAmbiguous) {
    return { currency: "", currencyAmbiguous: true };
  }
  if (currencyColCurrency) {
    if (
      explicitCurrencies.size > 0 &&
      [...explicitCurrencies].some((code) => code !== currencyColCurrency)
    ) {
      return { currency: "", currencyAmbiguous: true };
    }
    if (allowedIntersection && !allowedIntersection.has(currencyColCurrency)) {
      return { currency: "", currencyAmbiguous: true };
    }
    return { currency: currencyColCurrency, currencyAmbiguous: false };
  }
  if (explicitCurrencies.size > 1) {
    return { currency: "", currencyAmbiguous: true };
  }
  if (explicitCurrencies.size === 1) {
    const only = [...explicitCurrencies][0];
    if (!only || (allowedIntersection && !allowedIntersection.has(only))) {
      return { currency: "", currencyAmbiguous: true };
    }
    return { currency: only, currencyAmbiguous: false };
  }
  if (sawAnyAmbiguous) {
    return { currency: "", currencyAmbiguous: true };
  }
  return { currency: defaultCurrency, currencyAmbiguous: false };
}

/**
 * Updates a CSV column mapping while re-evaluating inferred currency whenever active monetary
 * columns change or a currency-column mapping is cleared. Deliberate fixed-currency selections
 * are tracked separately from currency-column selections, and active ambiguity state is preserved
 * across unrelated field edits (such as renaming the account).
 */
export function applyCsvMappingChange<K extends keyof CsvColumnMapping>(
  current: CsvColumnMapping,
  key: K,
  value: CsvColumnMapping[K],
  inspection: CsvHeaderInspection,
  currencyTouchedByUser: boolean,
  defaultCurrency: Currency = "GBP",
  currentCurrencyAmbiguous = Boolean(inspection.currencyAmbiguous),
): { mapping: CsvColumnMapping; currencyTouchedByUser: boolean; currencyAmbiguous: boolean } {
  const next: CsvColumnMapping = { ...current, [key]: value };
  if (key === "currency") {
    return {
      mapping: next,
      currencyTouchedByUser: Boolean(value),
      currencyAmbiguous: !value && currentCurrencyAmbiguous,
    };
  }
  if (key === "currencyColumn") {
    const hasCol = Boolean(value);
    if (hasCol) {
      return {
        mapping: next,
        // Never treat selecting a currency column as a deliberate fixed-currency selection.
        currencyTouchedByUser,
        currencyAmbiguous: false,
      };
    }
    if (currencyTouchedByUser) {
      return {
        mapping: next,
        currencyTouchedByUser: true,
        currencyAmbiguous: !next.currency && currentCurrencyAmbiguous,
      };
    }
    const evaluated = evaluateActiveMonetaryCurrency(next, inspection, defaultCurrency);
    return {
      mapping: { ...next, currency: evaluated.currency },
      currencyTouchedByUser: false,
      currencyAmbiguous: evaluated.currencyAmbiguous,
    };
  }
  if (!MONETARY_MAPPING_KEYS.has(key) || currencyTouchedByUser || next.currencyColumn) {
    return {
      mapping: next,
      currencyTouchedByUser,
      currencyAmbiguous: !next.currency && !next.currencyColumn && currentCurrencyAmbiguous,
    };
  }

  const evaluated = evaluateActiveMonetaryCurrency(next, inspection, defaultCurrency);
  return {
    mapping: { ...next, currency: evaluated.currency },
    currencyTouchedByUser: false,
    currencyAmbiguous: evaluated.currencyAmbiguous,
  };
}

export function CsvColumnMapper({
  idPrefix,
  inspection,
  mapping,
  currencyAmbiguous,
  pending,
  onChange,
  onDelimiterChange,
  onPreview,
}: {
  idPrefix: string;
  inspection: CsvHeaderInspection;
  mapping: CsvColumnMapping;
  currencyAmbiguous?: boolean;
  pending: boolean;
  onChange: <K extends keyof CsvColumnMapping>(key: K, value: CsvColumnMapping[K]) => void;
  onDelimiterChange?: (delimiter: CsvDelimiter) => void;
  onPreview: () => void;
}) {
  const hasCurrencyColumn = Boolean(mapping.currencyColumn);
  const showAmbiguous = currencyAmbiguous ?? Boolean(inspection.currencyAmbiguous);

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
          disabled={pending}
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
            disabled={pending || hasCurrencyColumn}
            onChange={(event) => onChange("currency", event.currentTarget.value as Currency | "")}
          >
            {!mapping.currency || showAmbiguous ? (
              <option value="">{t("banking.csvChooseCurrency")}</option>
            ) : null}
            {nativeCurrencies.map((code) => (
              <option key={code} value={code}>
                {formatCurrencyLabel(code)}
              </option>
            ))}
          </NativeSelect>
          {hasCurrencyColumn ? (
            <p className="text-caption text-muted-foreground">
              {t("banking.currencyFromColumnHelp")}
            </p>
          ) : showAmbiguous && !mapping.currency ? (
            <p className="text-caption text-muted-foreground">
              {t("banking.csvCurrencyAmbiguousHelp")}
            </p>
          ) : null}
        </div>
        <div className="grid gap-1.5">
          <label htmlFor={`${idPrefix}-delimiter`} className="text-body font-medium">
            {t("banking.csvDelimiter")}
          </label>
          <NativeSelect
            id={`${idPrefix}-delimiter`}
            value={mapping.delimiter ?? "auto"}
            disabled={pending}
            onChange={(event) => {
              const next = event.currentTarget.value as CsvDelimiter;
              if (onDelimiterChange) onDelimiterChange(next);
              else onChange("delimiter", next);
            }}
          >
            <option value="auto">
              {t("banking.csvDelimiterAuto", {
                delimiter: delimiterDisplayName(inspection.detectedDelimiter),
              })}
            </option>
            <option value=",">{t("banking.csvDelimiterComma")}</option>
            <option value=";">{t("banking.csvDelimiterSemicolon")}</option>
            <option value={"\t"}>{t("banking.csvDelimiterTab")}</option>
          </NativeSelect>
        </div>
        <div className="grid gap-1.5">
          <label htmlFor={`${idPrefix}-number-format`} className="text-body font-medium">
            {t("banking.csvNumberFormat")}
          </label>
          <NativeSelect
            id={`${idPrefix}-number-format`}
            value={mapping.numberFormat ?? "auto"}
            disabled={pending}
            onChange={(event) =>
              onChange("numberFormat", event.currentTarget.value as CsvNumberFormat)
            }
          >
            <option value="auto">{t("banking.csvNumberFormatAuto")}</option>
            <option value="dot">{t("banking.csvNumberFormatDot")}</option>
            <option value="comma">{t("banking.csvNumberFormatComma")}</option>
          </NativeSelect>
        </div>
        <div className="grid gap-1.5">
          <label htmlFor={`${idPrefix}-date`} className="text-body font-medium">
            {t("banking.dateColumn")}
          </label>
          <NativeSelect
            id={`${idPrefix}-date`}
            value={mapping.dateColumn}
            disabled={pending}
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
            disabled={pending}
            onChange={(event) => onChange("dateFormat", event.currentTarget.value as CsvDateFormat)}
          >
            <option value="auto">{t("banking.dateFormatAuto")}</option>
            <option value="uk">{t("banking.dateFormatUk")}</option>
            <option value="eu-dot">{t("banking.dateFormatEuDot")}</option>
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
            disabled={pending}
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
            disabled={pending}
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
            disabled={pending}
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
              disabled={pending}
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
                disabled={pending}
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
                disabled={pending}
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
        <div className="grid gap-1.5">
          <label htmlFor={`${idPrefix}-currency-col`} className="text-body font-medium">
            {t("banking.currencyColumnOptional")}
          </label>
          <NativeSelect
            id={`${idPrefix}-currency-col`}
            value={mapping.currencyColumn ?? ""}
            disabled={pending}
            onChange={(event) => onChange("currencyColumn", event.currentTarget.value)}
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
          <label htmlFor={`${idPrefix}-balance`} className="text-body font-medium">
            {t("banking.balanceColumnOptional")}
          </label>
          <NativeSelect
            id={`${idPrefix}-balance`}
            value={mapping.balanceColumn ?? ""}
            disabled={pending}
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
