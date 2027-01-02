"use client";

import { deserializeMoney } from "@ambial/core/money";
import { ArrowLeft, ArrowRight, FileSpreadsheet, SlidersHorizontal, Upload } from "lucide-react";
import { useId, useRef, useState } from "react";

import { MoneyAmount } from "@/components/money/money-amount";
import {
  Badge,
  Button,
  ButtonLink,
  EmptyState,
  Feedback,
  PageHeader,
  Panel,
  SummaryList,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui";
import { CompanyPage } from "@/features/shell/company-page";
import { useOptionalShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { formatDate } from "@/lib/format";
import {
  type CsvColumnMapping,
  type CsvDelimiter,
  type CsvHeaderInspection,
  type ImportResult,
  MAX_STATEMENT_BYTES,
  type StatementPreview,
} from "@/lib/statement-import";
import { cn } from "@/lib/utils";
import {
  applyCsvMappingChange,
  CsvColumnMapper,
  initialCsvMapping,
  isCsvMappingReady,
} from "./csv-column-mapper";

export type StatementActionResult<T> = { data: T } | { error: string };
export type StatementImportActions = {
  inspect?: (form: FormData) => Promise<StatementActionResult<CsvHeaderInspection>>;
  preview: (form: FormData) => Promise<StatementActionResult<StatementPreview>>;
  confirm: (form: FormData, fileHash: string) => Promise<StatementActionResult<ImportResult>>;
  previewCsv?: (
    form: FormData,
    mapping: CsvColumnMapping,
  ) => Promise<StatementActionResult<StatementPreview>>;
  confirmCsv?: (
    form: FormData,
    mapping: CsvColumnMapping,
    fileHash: string,
  ) => Promise<StatementActionResult<ImportResult>>;
};

export function StatementImport({
  companyId,
  companyName,
  actions,
}: {
  companyId: string;
  companyName: string;
  actions: StatementImportActions;
}) {
  const shell = useOptionalShell();
  const defaultCurrency = shell?.company.reportingCurrency ?? "GBP";
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const requestSeq = useRef(0);
  const [file, setFile] = useState<File | null>(null);
  const [inspection, setInspection] = useState<CsvHeaderInspection | null>(null);
  const [mapping, setMapping] = useState<CsvColumnMapping | null>(null);
  const [currencyTouchedByUser, setCurrencyTouchedByUser] = useState(false);
  const [currencyAmbiguous, setCurrencyAmbiguous] = useState(false);
  const [mode, setMode] = useState<"revolut" | "csv">("revolut");
  const [preview, setPreview] = useState<StatementPreview | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<"preview" | "confirm" | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const base = `/app/companies/${companyId}`;

  async function runRevolutPreview(targetFile: File, seq: number) {
    const form = new FormData();
    form.set("file", targetFile);
    const response = await actions.preview(form);
    if (seq !== requestSeq.current) return;
    if ("error" in response) {
      setError(response.error);
      setPreview(null);
    } else {
      setMode("revolut");
      setPreview(response.data);
      setConfirmed(false);
    }
  }

  async function runPreview(targetFile: File) {
    const seq = ++requestSeq.current;
    setError("");
    setPending("preview");
    try {
      if (actions.inspect && actions.previewCsv) {
        const form = new FormData();
        form.set("file", targetFile);
        const inspected = await actions.inspect(form);
        if (seq !== requestSeq.current) return;
        if ("error" in inspected) {
          setError(inspected.error);
          setPreview(null);
          return;
        }
        if (inspected.data.isRevolut) {
          setInspection(null);
          setMapping(null);
          await runRevolutPreview(targetFile, seq);
        } else {
          setMode("csv");
          setInspection(inspected.data);
          setMapping(initialCsvMapping(targetFile.name, inspected.data, defaultCurrency));
          setCurrencyTouchedByUser(false);
          setCurrencyAmbiguous(Boolean(inspected.data.currencyAmbiguous));
          setPreview(null);
        }
      } else {
        await runRevolutPreview(targetFile, seq);
      }
    } catch {
      if (seq === requestSeq.current) {
        setError(t("banking.theStatementCouldNotBeUploadedCheckYour"));
        setPreview(null);
      }
    } finally {
      if (seq === requestSeq.current) setPending(null);
    }
  }

  async function runGenericPreview() {
    if (!file || !mapping || !actions.previewCsv || !isCsvMappingReady(mapping)) return;
    const seq = ++requestSeq.current;
    setError("");
    setPending("preview");
    const form = new FormData();
    form.set("file", file);
    const cleaned: CsvColumnMapping = {
      ...mapping,
      accountName: mapping.accountName.trim(),
      currencyColumn: mapping.currencyColumn || undefined,
      delimiter: mapping.delimiter ?? "auto",
      numberFormat: mapping.numberFormat ?? "auto",
      referenceColumn: mapping.referenceColumn || undefined,
      balanceColumn: mapping.balanceColumn || undefined,
      amountColumn: mapping.amountMode === "signed" ? mapping.amountColumn : undefined,
      debitColumn: mapping.amountMode === "split" ? mapping.debitColumn : undefined,
      creditColumn: mapping.amountMode === "split" ? mapping.creditColumn : undefined,
    };
    try {
      const response = await actions.previewCsv(form, cleaned);
      if (seq !== requestSeq.current) return;
      if ("error" in response) {
        setError(response.error);
        setPreview(null);
      } else {
        setMapping(cleaned);
        setPreview(response.data);
        setConfirmed(false);
      }
    } catch {
      if (seq === requestSeq.current) {
        setError(t("banking.theStatementCouldNotBeUploadedCheckYour"));
        setPreview(null);
      }
    } finally {
      if (seq === requestSeq.current) setPending(null);
    }
  }

  async function confirmImport() {
    if (!file || !preview || pending) return;
    setError("");
    setPending("confirm");
    const form = new FormData();
    form.set("file", file);
    try {
      const response =
        mode === "csv" && mapping && actions.confirmCsv
          ? await actions.confirmCsv(form, mapping, preview.fileHash)
          : await actions.confirm(form, preview.fileHash);
      if ("error" in response) setError(response.error);
      else setResult(response.data);
    } catch {
      setError(t("banking.theStatementCouldNotBeUploadedCheckYour"));
    } finally {
      setPending(null);
    }
  }

  function handleFileSelected(next: File | null) {
    setPreview(null);
    setInspection(null);
    setMapping(null);
    setResult(null);
    setError("");
    setConfirmed(false);
    if (!next) {
      setFile(null);
      return;
    }
    if (!next.name.toLowerCase().endsWith(".csv") || next.size > MAX_STATEMENT_BYTES) {
      setError(t("banking.chooseARevolutBusinessCsvFileSmallerThan"));
      setFile(null);
      return;
    }
    setFile(next);
    void runPreview(next);
  }

  function updateMapping<K extends keyof CsvColumnMapping>(key: K, value: CsvColumnMapping[K]) {
    if (!mapping || !inspection) return;
    const updated = applyCsvMappingChange(
      mapping,
      key,
      value,
      inspection,
      currencyTouchedByUser,
      defaultCurrency,
      currencyAmbiguous,
    );
    setMapping(updated.mapping);
    setCurrencyTouchedByUser(updated.currencyTouchedByUser);
    setCurrencyAmbiguous(updated.currencyAmbiguous);
    setError("");
  }

  async function handleDelimiterChange(nextDelimiter: CsvDelimiter) {
    if (!file || !actions.inspect) {
      updateMapping("delimiter", nextDelimiter);
      return;
    }
    const seq = ++requestSeq.current;
    setError("");
    setPending("preview");
    try {
      const form = new FormData();
      form.set("file", file);
      form.set("delimiter", nextDelimiter);
      const inspected = await actions.inspect(form);
      if (seq !== requestSeq.current) return;
      if ("error" in inspected) {
        // Keep the last successfully inspected delimiter, headers, and mapping intact so the
        // displayed sample rows and preview request never diverge.
        setError(inspected.error);
      } else {
        setInspection(inspected.data);
        const nextMapping = initialCsvMapping(file.name, inspected.data, defaultCurrency);
        setMapping((current) => {
          const latestAccountName = current?.accountName;
          return {
            ...nextMapping,
            ...(latestAccountName !== undefined ? { accountName: latestAccountName } : {}),
            delimiter: nextDelimiter,
          };
        });
        setCurrencyTouchedByUser(false);
        setCurrencyAmbiguous(Boolean(inspected.data.currencyAmbiguous));
      }
    } catch {
      if (seq === requestSeq.current) {
        setError(t("banking.theStatementCouldNotBeUploadedCheckYour"));
      }
    } finally {
      if (seq === requestSeq.current) setPending(null);
    }
  }

  return (
    <CompanyPage>
      <ButtonLink
        href={`${base}/bank-accounts`}
        variant="ghost"
        size="sm"
        leadingIcon={<ArrowLeft />}
        className="mb-3 -ml-2"
      >
        {t("banking.bankAccounts")}
      </ButtonLink>
      <PageHeader title={t("banking.importStatement")} />
      <div className="grid items-start gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
        <div className="grid min-w-0 gap-4">
          <section
            aria-label={t("banking.importStatement")}
            onDragEnter={(event) => {
              if (event.dataTransfer.types.includes("Files")) {
                event.preventDefault();
                setDragging(true);
              }
            }}
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes("Files")) {
                event.preventDefault();
                setDragging(true);
              }
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setDragging(false);
              }
            }}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              if (pending === "confirm") return;
              handleFileSelected(event.dataTransfer.files?.[0] ?? null);
            }}
            className={cn(
              "grid gap-3 rounded-lg border border-dashed p-5 transition-colors",
              dragging
                ? "border-primary bg-accent/60"
                : "border-border bg-subtle/40 hover:border-muted-foreground/40",
            )}
          >
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-md border border-border bg-card text-muted-foreground">
                {file ? (
                  <FileSpreadsheet className="size-4 text-foreground" aria-hidden="true" />
                ) : (
                  <Upload className="size-4" aria-hidden="true" />
                )}
              </div>
              <div className="min-w-0">
                <label htmlFor={id} className="block text-body font-medium text-foreground">
                  {t("banking.statementFile")}
                </label>
                <p id={`${id}-hint`} className="mt-0.5 text-caption text-muted-foreground">
                  {file ? file.name : t("banking.dropCsvHere")}
                </p>
              </div>
            </div>
            <input
              ref={inputRef}
              id={id}
              type="file"
              accept=".csv,text/csv"
              disabled={pending === "confirm"}
              aria-describedby={`${id}-hint`}
              className="sr-only"
              onChange={(event) => {
                handleFileSelected(event.currentTarget.files?.[0] ?? null);
                event.currentTarget.value = "";
              }}
            />
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant={file ? "secondary" : "primary"}
                disabled={pending === "confirm"}
                leadingIcon={<Upload />}
                onClick={() => inputRef.current?.click()}
              >
                {file ? t("banking.chooseAnotherFile") : t("banking.chooseFile")}
              </Button>
              {!preview && !inspection && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={!file || Boolean(pending)}
                  loading={pending === "preview"}
                  onClick={() => file && void runPreview(file)}
                >
                  {t("banking.previewStatement")}
                </Button>
              )}
            </div>
            <p className="text-caption text-muted-foreground">
              {t("banking.exportAnAccountStatementAsCsvFromRevolut")}
            </p>
          </section>
          {error && (
            <Feedback tone="danger" title={t("banking.theStatementCouldNotBeImported")}>
              {error}
            </Feedback>
          )}
        </div>
        {result ? (
          <Panel className="grid gap-5 p-5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h2 className="text-section">{t("banking.statementImported")}</h2>
                <p className="break-all font-mono text-caption text-muted-foreground">
                  {file?.name}
                </p>
              </div>
              <Badge tone="success">{t("banking.imported")}</Badge>
            </div>
            <Feedback tone="success" title={t("banking.importComplete")}>
              <p>
                {t("banking.importResults", {
                  imported: result.importedCount,
                  duplicates: result.duplicateCount,
                })}
                {result.autoApprovedCount && result.autoApprovedCount > 0
                  ? ` ${t("banking.importAutoApprovedSummary", { count: result.autoApprovedCount })}`
                  : ""}
              </p>
              <ButtonLink
                href={
                  result.importedCount > (result.autoApprovedCount ?? 0)
                    ? `${base}/transactions?view=review`
                    : `${base}/transactions`
                }
                variant="primary"
                trailingIcon={<ArrowRight />}
                className="mt-3"
              >
                {result.importedCount > (result.autoApprovedCount ?? 0)
                  ? t("banking.reviewImportedTransactions")
                  : t("banking.viewTransactions")}
              </ButtonLink>
            </Feedback>
            <p className="text-caption text-muted-foreground">
              {result.autoApprovedCount && result.autoApprovedCount > 0
                ? t("banking.importAutoApprovedFootnote")
                : t("banking.importedTransactionsNeedReviewBeforeTheyChangeYour")}
            </p>
          </Panel>
        ) : preview ? (
          <Panel className="grid gap-5 p-5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h2 className="text-section">{t("banking.preview")}</h2>
                <p className="break-all font-mono text-caption text-muted-foreground">
                  {file?.name}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {mode === "csv" && inspection ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    leadingIcon={<SlidersHorizontal />}
                    disabled={Boolean(pending)}
                    onClick={() => {
                      setPreview(null);
                      setConfirmed(false);
                    }}
                  >
                    {t("banking.editColumnMapping")}
                  </Button>
                ) : null}
                <Badge tone={preview.newCount ? "accent" : "neutral"}>
                  {preview.newCount ? t("banking.readyToImport") : t("banking.alreadyImported")}
                </Badge>
              </div>
            </div>
            <div className="grid gap-4">
              <SummaryList
                items={[
                  { label: t("banking.company"), value: companyName },
                  { label: t("banking.file"), value: file?.name },
                  { label: t("banking.rowsInFile"), value: preview.rows.length },
                  { label: t("banking.newTransactions"), value: preview.newCount },
                  { label: t("banking.duplicatesSkipped"), value: preview.duplicateCount },
                ]}
              />
              {preview.newCount === 0 && (
                <p className="text-body text-muted-foreground">
                  {t("banking.thereAreNoNewTransactionsInThisStatement")}
                </p>
              )}
            </div>
            {preview.newCount > 0 && (
              <div className="grid gap-3 rounded-lg border border-border bg-subtle/60 p-4">
                <label className="flex cursor-pointer items-start gap-3 text-body">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    disabled={Boolean(pending)}
                    onChange={(event) => setConfirmed(event.currentTarget.checked)}
                    className="mt-1 size-4 accent-foreground"
                  />
                  <span>{t("banking.reviewedTransactions", { companyName })}</span>
                </label>
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    variant="primary"
                    disabled={!confirmed || Boolean(pending)}
                    loading={pending === "confirm"}
                    onClick={() => void confirmImport()}
                  >
                    {t("banking.importTransactions", { count: preview.newCount })}
                  </Button>
                  <p className="text-caption text-muted-foreground">
                    {t("banking.importingAddsTransactionsForReviewApprovalIsA")}
                  </p>
                </div>
              </div>
            )}
            <div className="overflow-hidden rounded-md border border-border">
              <Table
                aria-label={t("banking.statementRows")}
                containerClassName="max-h-[28rem] overflow-y-auto"
              >
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("banking.date")}</TableHead>
                    <TableHead>{t("banking.description")}</TableHead>
                    <TableHead className="max-md:hidden">{t("banking.account")}</TableHead>
                    <TableHead align="end">{t("banking.amount")}</TableHead>
                    <TableHead>{t("banking.result")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {preview.rows.map((row) => (
                    <TableRow key={row.rowNumber}>
                      <TableCell className="whitespace-nowrap text-muted-foreground">
                        {formatDate(row.completedDate)}
                      </TableCell>
                      <TableCell className="max-w-sm whitespace-pre-line break-words font-mono text-caption">
                        {row.description}
                      </TableCell>
                      <TableCell className="max-md:hidden">{row.account}</TableCell>
                      <TableCell align="end">
                        <MoneyAmount value={deserializeMoney(row.amount)} />
                      </TableCell>
                      <TableCell>
                        <Badge tone={row.status === "new" ? "accent" : "neutral"}>
                          {row.status === "new" ? t("banking.new") : t("banking.duplicate")}
                        </Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </Panel>
        ) : inspection && mapping ? (
          <CsvColumnMapper
            idPrefix={id}
            inspection={inspection}
            mapping={mapping}
            currencyAmbiguous={currencyAmbiguous}
            pending={pending === "preview"}
            onChange={updateMapping}
            onDelimiterChange={(next) => void handleDelimiterChange(next)}
            onPreview={() => void runGenericPreview()}
          />
        ) : (
          <Panel className="p-5">
            <h2 className="text-section">{t("banking.preview")}</h2>
            <EmptyState
              icon={<Upload />}
              title={
                pending === "preview"
                  ? t("banking.previewingStatement")
                  : file
                    ? t("banking.statementReadyToPreview")
                    : t("banking.noStatementSelected")
              }
              description={t("banking.chooseARevolutBusinessCsvThenPreviewIts")}
            />
          </Panel>
        )}
      </div>
    </CompanyPage>
  );
}
