"use client";

import { deserializeMoney } from "@ambial/core/money";
import { ArrowLeft, ArrowRight, FileSpreadsheet, Upload } from "lucide-react";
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
import { t } from "@/i18n";
import { formatDate } from "@/lib/format";
import {
  MAX_STRIPE_CSV_BYTES,
  type StripePayoutImportResult,
  type StripePayoutPreview,
} from "@/lib/stripe-payouts";
import { cn } from "@/lib/utils";

type ActionResult<T> = { data: T } | { error: string };
export type StripeImportActions = {
  preview: (form: FormData) => Promise<ActionResult<StripePayoutPreview>>;
  confirm: (form: FormData, fileHash: string) => Promise<ActionResult<StripePayoutImportResult>>;
};

export function StripePayoutImport({
  companyId,
  companyName,
  actions,
}: {
  companyId: string;
  companyName: string;
  actions: StripeImportActions;
}) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const requestSeq = useRef(0);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<StripePayoutPreview | null>(null);
  const [result, setResult] = useState<StripePayoutImportResult | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<"preview" | "confirm" | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const base = `/app/companies/${companyId}`;

  async function runPreview(targetFile: File) {
    const seq = ++requestSeq.current;
    setError("");
    setPending("preview");
    const form = new FormData();
    form.set("file", targetFile);
    try {
      const response = await actions.preview(form);
      if (seq !== requestSeq.current) return;
      if ("error" in response) {
        setError(response.error);
        setPreview(null);
      } else {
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
      const response = await actions.confirm(form, preview.fileHash);
      if ("error" in response) setError(response.error);
      else setResult(response.data);
    } catch {
      setError(t("banking.theStatementCouldNotBeUploadedCheckYour"));
    } finally {
      setPending(null);
    }
  }

  function handleFile(next: File | null) {
    setPreview(null);
    setResult(null);
    setError("");
    setConfirmed(false);
    if (!next) {
      setFile(null);
      return;
    }
    if (!next.name.toLowerCase().endsWith(".csv") || next.size > MAX_STRIPE_CSV_BYTES) {
      setError(t("banking.stripePayoutCsvInvalid"));
      setFile(null);
      return;
    }
    setFile(next);
    void runPreview(next);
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
      <PageHeader title={t("banking.stripePayoutsTitle")} />
      <div className="grid items-start gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
        <div className="grid min-w-0 gap-4">
          <section
            aria-label={t("banking.stripePayoutsTitle")}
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
              handleFile(event.dataTransfer.files?.[0] ?? null);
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
                  {t("banking.stripePayoutFile")}
                </label>
                <p id={`${id}-hint`} className="mt-0.5 text-caption text-muted-foreground">
                  {file ? file.name : t("banking.dropStripeCsvHere")}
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
                handleFile(event.currentTarget.files?.[0] ?? null);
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
            </div>
            <p className="text-caption text-muted-foreground">{t("banking.stripeExportHelp")}</p>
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
                <h2 className="text-section">{t("banking.stripePayoutsImported")}</h2>
                <p className="break-all font-mono text-caption text-muted-foreground">
                  {file?.name}
                </p>
              </div>
              <Badge tone="success">{t("banking.imported")}</Badge>
            </div>
            <Feedback tone="success" title={t("banking.importComplete")}>
              <p>
                {t("banking.stripeImportResults", {
                  imported: result.importedCount,
                  duplicates: result.duplicateCount,
                })}
              </p>
              <ButtonLink
                href={`${base}/transactions?view=review`}
                variant="primary"
                trailingIcon={<ArrowRight />}
                className="mt-3"
              >
                {t("banking.reviewImportedTransactions")}
              </ButtonLink>
            </Feedback>
            <p className="text-caption text-muted-foreground">{t("banking.stripeMatchHint")}</p>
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
              <Badge tone={preview.newCount ? "accent" : "neutral"}>
                {preview.newCount ? t("banking.readyToImport") : t("banking.alreadyImported")}
              </Badge>
            </div>
            <SummaryList
              items={[
                { label: t("banking.company"), value: companyName },
                { label: t("banking.file"), value: file?.name },
                { label: t("banking.newTransactions"), value: preview.newCount },
                { label: t("banking.duplicatesSkipped"), value: preview.duplicateCount },
              ]}
            />
            {preview.newCount === 0 && (
              <p className="text-body text-muted-foreground">{t("banking.stripeNoNewBatches")}</p>
            )}
            <div className="rounded-md border border-border">
              <Table aria-label={t("banking.stripePayoutsTitle")}>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("banking.date")}</TableHead>
                    <TableHead>{t("banking.stripePayoutId")}</TableHead>
                    <TableHead align="end">{t("banking.stripeGrossSales")}</TableHead>
                    <TableHead align="end">{t("banking.stripeRefunds")}</TableHead>
                    <TableHead align="end">{t("banking.stripeFees")}</TableHead>
                    <TableHead align="end">{t("banking.stripeNetPayout")}</TableHead>
                    <TableHead>{t("banking.result")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {preview.batches.map((batch) => (
                    <TableRow key={batch.payoutId}>
                      <TableCell className="whitespace-nowrap text-muted-foreground">
                        {formatDate(batch.payoutDate)}
                      </TableCell>
                      <TableCell>
                        <div className="font-mono text-caption">{batch.payoutId}</div>
                        <div className="text-caption text-muted-foreground">
                          {t("banking.stripeTransactionsCount", { count: batch.transactionCount })}
                        </div>
                      </TableCell>
                      <TableCell align="end">
                        <MoneyAmount value={deserializeMoney(batch.grossSales)} />
                      </TableCell>
                      <TableCell align="end">
                        <MoneyAmount value={deserializeMoney(batch.refunds)} />
                      </TableCell>
                      <TableCell align="end">
                        <MoneyAmount value={deserializeMoney(batch.fees)} />
                      </TableCell>
                      <TableCell align="end" className="font-medium">
                        <MoneyAmount value={deserializeMoney(batch.net)} />
                      </TableCell>
                      <TableCell>
                        <Badge tone={batch.status === "new" ? "accent" : "neutral"}>
                          {batch.status === "new" ? t("banking.new") : t("banking.duplicate")}
                        </Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            {preview.newCount > 0 && (
              <div className="grid gap-4 border-t border-border pt-4">
                <label className="flex cursor-pointer items-start gap-3 text-body">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    disabled={Boolean(pending)}
                    onChange={(event) => setConfirmed(event.currentTarget.checked)}
                    className="mt-1 size-4 accent-foreground"
                  />
                  <span>{t("banking.stripeReviewedBatches", { companyName })}</span>
                </label>
                <div>
                  <Button
                    variant="primary"
                    disabled={!confirmed || Boolean(pending)}
                    loading={pending === "confirm"}
                    onClick={() => void confirmImport()}
                  >
                    {t("banking.stripeImportBatches", { count: preview.newCount })}
                  </Button>
                </div>
              </div>
            )}
          </Panel>
        ) : (
          <Panel className="p-5">
            <h2 className="text-section">{t("banking.preview")}</h2>
            <EmptyState
              icon={<Upload />}
              title={
                pending === "preview"
                  ? t("banking.stripePreviewing")
                  : t("banking.noStatementSelected")
              }
              description={t("banking.stripeExportHelp")}
            />
          </Panel>
        )}
      </div>
    </CompanyPage>
  );
}
