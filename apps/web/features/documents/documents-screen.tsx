"use client";

import type { FxRateInput } from "@ambial/core/fx";
import { deserializeMoney } from "@ambial/core/money";
import { FileText, Sparkles, Upload } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { MoneyAmount } from "@/components/money/money-amount";
import {
  Badge,
  Button,
  ButtonLink,
  EmptyState,
  Feedback,
  NativeSelect,
  PageHeader,
  SearchField,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableRowLink,
  useDetailPanelReveal,
} from "@/components/ui";
import { PersonalExpenseDialog } from "@/features/personal-expenses/personal-expense-dialog";
import { CompanyPage } from "@/features/shell/company-page";
import { useCompany, useShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { hasCompanyPermission, isActionAllowed } from "@/lib/company-capabilities";
import type { ExpenseCategoryChoice } from "@/lib/expenses";
import { formatDate } from "@/lib/format";
import type { PersonalExpense } from "@/lib/personal-expenses";
import { planReceiptAutoMatches, suggestPersonalExpensesForReceipt } from "@/lib/receipt-matching";
import type { Receipt, ReceiptMatchDismissal } from "@/lib/receipts";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { cn } from "@/lib/utils";
import { ReceiptBatchMatchDialog } from "./receipt-batch-match-dialog";
import { dismissReceiptMatch, setReceiptLink, uploadReceipt } from "./receipt-client";
import { ReceiptDetail } from "./receipt-detail";
import { ReceiptLinkDialog } from "./receipt-link-dialog";

const filters = [
  { id: "all", label: t("documents.allDocuments") },
  { id: "suggested", label: t("documents.matchSuggested") },
  { id: "linked", label: t("documents.linked") },
  { id: "unmatched", label: t("documents.unmatched") },
] as const;

export function DocumentsScreen({
  receipts,
  transactions,
  categories = [],
  personalExpenses = [],
  dismissals = [],
  fxRates = [],
}: {
  receipts: Receipt[];
  transactions: ImportedStatementRow[];
  categories?: ExpenseCategoryChoice[];
  personalExpenses?: PersonalExpense[];
  dismissals?: ReceiptMatchDismissal[];
  fxRates?: FxRateInput[];
}) {
  const { companyId, companyName } = useCompany();
  const { capabilities } = useShell();
  const canWriteBooks = hasCompanyPermission(capabilities.role, "bookkeeping.write");
  const canRecordPersonalExpense = isActionAllowed(capabilities.personalExpenses.create);
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const inputRef = useRef<HTMLInputElement>(null);
  const uploading = useRef(false);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [dialog, setDialog] = useState<"link" | "unlink" | "personal" | "batch" | null>(null);
  const query = params.get("q") ?? "";
  const filterParam = params.get("filter");
  const filter = filters.some((option) => option.id === filterParam) ? filterParam : "all";
  const selectedId = params.get("document");

  const matchPlan = useMemo(
    () => planReceiptAutoMatches(receipts, transactions, { dismissals, fxRates }),
    [receipts, transactions, dismissals, fxRates],
  );
  const linkedPersonalExpenseIds = useMemo(
    () =>
      new Set(
        receipts.flatMap((receipt) =>
          receipt.personalExpenseId ? [receipt.personalExpenseId] : [],
        ),
      ),
    [receipts],
  );
  const activePersonalExpenses = useMemo(
    () => personalExpenses.filter((expense) => !expense.reversal),
    [personalExpenses],
  );

  const merged = [...receipts].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  const rows = merged.filter((receipt) => {
    const isLinked = Boolean(receipt.transactionId || receipt.personalExpenseId);
    const hasSuggested = !isLinked && matchPlan.byReceiptId.has(receipt.id);
    if (filter === "linked" && !isLinked) return false;
    if (filter === "unmatched" && isLinked) return false;
    if (filter === "suggested" && !hasSuggested) return false;
    const transaction = transactions.find((row) => row.id === receipt.transactionId);
    const personal = personalExpenses.find((expense) => expense.id === receipt.personalExpenseId);
    return [
      receipt.fileName,
      receipt.extracted?.supplier,
      receipt.extracted?.reference,
      transaction?.description,
      transaction?.reference,
      personal?.supplier,
      personal?.purpose,
    ]
      .join(" ")
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase());
  });
  const selected = rows.find((receipt) => receipt.id === selectedId);
  const transaction = transactions.find((row) => row.id === selected?.transactionId);
  const personalExpense = personalExpenses.find(
    (expense) => expense.id === selected?.personalExpenseId,
  );
  const suggestions = selected ? (matchPlan.byReceiptId.get(selected.id) ?? []) : [];
  const personalSuggestions = useMemo(
    () =>
      selected && !selected.transactionId && !selected.personalExpenseId
        ? suggestPersonalExpensesForReceipt(
            selected,
            activePersonalExpenses,
            linkedPersonalExpenseIds,
          )
        : [],
    [selected, activePersonalExpenses, linkedPersonalExpenseIds],
  );
  const { panelRef, rememberListPosition } = useDetailPanelReveal(selected?.id);

  function href(changes: Record<string, string | undefined>) {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(changes)) {
      if (!value || value === "all") next.delete(key);
      else next.set(key, value);
    }
    const search = next.toString();
    return search ? `${pathname}?${search}` : pathname;
  }
  function update(changes: Record<string, string | undefined>) {
    setDialog(null);
    setNotice("");
    setError("");
    router.replace(href(changes), { scroll: false });
  }
  function changed(receipt: Receipt) {
    setDialog(null);
    setNotice(
      receipt.transactionId ? t("documents.receiptLinked") : t("documents.receiptUnlinked"),
    );
    router.refresh();
  }
  async function quickLinkSuggested(receipt: Receipt, suggestedTx: ImportedStatementRow) {
    setNotice("");
    setError("");
    await setReceiptLink(companyId, receipt.id, receipt.transactionId, suggestedTx.id);
    setNotice(t("documents.receiptLinked"));
    router.refresh();
  }
  async function dismissSuggested(receipt: Receipt, suggestedTxId: string) {
    setNotice("");
    setError("");
    await dismissReceiptMatch(companyId, receipt.id, suggestedTxId);
    setNotice(t("documents.suggestionDismissed"));
    router.refresh();
  }
  async function upload(files: File[]) {
    if (!files.length || uploading.current) return;
    uploading.current = true;
    setBusy(true);
    setNotice("");
    setError("");
    const failures: string[] = [];
    const saved: Receipt[] = [];
    for (const file of files) {
      try {
        saved.push(await uploadReceipt(companyId, file));
      } catch (cause) {
        failures.push(
          t("documents.fileUploadError", {
            fileName: file.name,
            error: cause instanceof Error ? cause.message : t("documents.uploadFailedTryAgain"),
          }),
        );
      }
    }
    if (saved.length) setNotice(t("documents.receiptsUploaded", { count: saved.length }));
    if (failures.length) setError(failures.join(" "));
    setBusy(false);
    uploading.current = false;
    if (inputRef.current) inputRef.current.value = "";
    router.refresh();
  }

  return (
    <CompanyPage>
      <section
        aria-label={t("documents.receiptUploads")}
        onDragEnter={(event) => {
          if (canWriteBooks && event.dataTransfer.types.includes("Files")) {
            event.preventDefault();
            setDragging(true);
          }
        }}
        onDragOver={(event) => {
          if (canWriteBooks && event.dataTransfer.types.includes("Files")) {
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
          if (canWriteBooks) {
            void upload(Array.from(event.dataTransfer.files));
          }
        }}
        className={cn(
          "rounded-lg transition-colors",
          dragging && "outline-2 outline-dashed outline-offset-4 outline-primary",
        )}
      >
        <PageHeader
          title={t("documents.documents")}
          actions={
            canWriteBooks ? (
              <Button
                size="sm"
                variant="primary"
                loading={busy}
                leadingIcon={<Upload />}
                onClick={() => inputRef.current?.click()}
              >
                {t("documents.uploadReceipts")}
              </Button>
            ) : undefined
          }
        />
        {canWriteBooks && (
          <input
            ref={inputRef}
            className="sr-only"
            tabIndex={-1}
            aria-label={t("documents.receiptFiles")}
            type="file"
            accept="application/pdf,image/jpeg,image/png"
            multiple
            disabled={busy}
            onChange={(event) => void upload(Array.from(event.currentTarget.files ?? []))}
          />
        )}
        {dragging && (
          <div
            role="status"
            className="mb-4 flex items-center gap-2 rounded-lg border border-dashed border-primary bg-accent/60 px-4 py-3 text-body font-medium text-accent-foreground"
          >
            <Upload className="size-4 shrink-0" aria-hidden="true" />
            {t("documents.dropReceiptsHere")}
          </div>
        )}
        {notice && <Feedback tone="success" title={notice} className="mb-4" />}
        {error && <Feedback tone="danger" title={error} className="mb-4" />}
        {canWriteBooks && matchPlan.matches.length > 0 && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-subtle/60 px-4 py-3">
            <div className="flex min-w-0 items-start gap-2.5">
              <Sparkles className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
              <div className="min-w-0">
                <p className="text-body font-medium text-foreground">
                  {t("documents.batchMatchBannerTitle", { count: matchPlan.matches.length })}
                </p>
                <p className="text-caption text-muted-foreground">
                  {matchPlan.clearMatches.length > 0
                    ? t("documents.batchMatchBannerDescription", {
                        clearCount: matchPlan.clearMatches.length,
                      })
                    : t("documents.batchMatchBannerPossibleDescription")}
                </p>
              </div>
            </div>
            <Button
              size="sm"
              variant={matchPlan.clearMatches.length > 0 ? "primary" : "secondary"}
              onClick={() => setDialog("batch")}
            >
              {t("documents.reviewMatches")}
            </Button>
          </div>
        )}
        {merged.length > 0 && (
          <div className="mb-4 flex flex-wrap gap-2">
            <SearchField
              label={t("documents.searchDocuments")}
              placeholder={t("documents.searchFileNameOrTransaction")}
              className="min-w-[220px] flex-1 sm:max-w-[340px]"
              value={query}
              onChange={(event) => update({ q: event.currentTarget.value, document: undefined })}
            />
            <label className="sr-only" htmlFor="documents-filter">
              {t("documents.linkStatus")}
            </label>
            <NativeSelect
              id="documents-filter"
              className="w-auto"
              value={filter ?? "all"}
              onChange={(event) =>
                update({ filter: event.currentTarget.value, document: undefined })
              }
            >
              {filters.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </NativeSelect>
          </div>
        )}
        <div
          className={cn(
            "grid items-start gap-5",
            selected && "lg:grid-cols-[minmax(0,1fr)_minmax(360px,420px)]",
          )}
        >
          <div className={cn("min-w-0", selected && "max-lg:hidden")}>
            {rows.length === 0 ? (
              <EmptyState
                className="rounded-lg border border-border"
                icon={merged.length ? undefined : <FileText />}
                title={
                  merged.length
                    ? t("documents.noDocumentsMatchTheseFilters")
                    : t("documents.noReceiptsUploaded")
                }
                description={
                  merged.length
                    ? t("documents.tryADifferentSearchOrLinkStatus")
                    : canWriteBooks
                      ? t("documents.dropPdfJpgOrPngFilesHereOr")
                      : t("documents.noReceiptsUploadedViewer")
                }
                action={
                  merged.length ? (
                    <ButtonLink href={href({ q: undefined, filter: undefined })} scroll={false}>
                      {t("documents.clearFilters")}
                    </ButtonLink>
                  ) : canWriteBooks ? (
                    <Button
                      variant="primary"
                      disabled={busy}
                      leadingIcon={<Upload />}
                      onClick={() => inputRef.current?.click()}
                    >
                      {t("documents.uploadReceipts")}
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div className="rounded-lg border border-border">
                <Table aria-label={t("documents.documents")}>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t("documents.document")}</TableHead>
                      <TableHead className="max-md:hidden">{t("documents.uploaded")}</TableHead>
                      <TableHead align="end">{t("documents.amount")}</TableHead>
                      <TableHead className="max-sm:hidden">{t("documents.status")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.map((receipt) => {
                      const linked = transactions.find((row) => row.id === receipt.transactionId);
                      const personal = personalExpenses.find(
                        (expense) => expense.id === receipt.personalExpenseId,
                      );
                      const current = receipt.id === selectedId;
                      const isLinked = Boolean(receipt.transactionId || receipt.personalExpenseId);
                      const hasSuggestion = !isLinked && matchPlan.byReceiptId.has(receipt.id);
                      const extractedSummary = [
                        receipt.extracted?.supplier,
                        receipt.extracted?.date ? formatDate(receipt.extracted.date) : null,
                      ]
                        .filter(Boolean)
                        .join(" · ");
                      const statusTone = isLinked
                        ? "success"
                        : hasSuggestion
                          ? "accent"
                          : "neutral";
                      const statusLabel = isLinked
                        ? t("documents.linked")
                        : hasSuggestion
                          ? t("documents.matchSuggested")
                          : t("documents.unmatched");
                      const subtitle = linked
                        ? t("documents.transactionDescriptionDate", {
                            description: linked.description,
                            date: formatDate(linked.completedDate),
                          })
                        : personal
                          ? t("documents.personallyPaidDescription", {
                              supplier: personal.supplier,
                              date: formatDate(personal.date),
                            })
                          : extractedSummary;
                      return (
                        <TableRow key={receipt.id} interactive selected={current}>
                          <TableCell>
                            <TableRowLink
                              href={href({ document: current ? undefined : receipt.id })}
                              scroll={false}
                              current={current}
                              onClick={rememberListPosition}
                            >
                              {receipt.fileName}
                            </TableRowLink>
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
                              {subtitle ? <span>{subtitle}</span> : null}
                              <span className="sm:hidden">
                                <Badge tone={statusTone}>{statusLabel}</Badge>
                              </span>
                            </div>
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-muted-foreground max-md:hidden">
                            {formatDate(receipt.uploadedAt)}
                          </TableCell>
                          <TableCell align="end">
                            {linked ? (
                              <MoneyAmount value={deserializeMoney(linked.amount)} />
                            ) : personal ? (
                              <MoneyAmount value={deserializeMoney(personal.amount)} />
                            ) : receipt.extracted?.total ? (
                              <span className="text-muted-foreground">
                                <MoneyAmount value={deserializeMoney(receipt.extracted.total)} />
                              </span>
                            ) : null}
                          </TableCell>
                          <TableCell className="max-sm:hidden">
                            <Badge tone={statusTone}>{statusLabel}</Badge>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>
          {selected && (
            <div ref={panelRef} className="scroll-mt-4 lg:sticky lg:top-4">
              <ReceiptDetail
                key={selected.id}
                personalExpenses={activePersonalExpenses}
                receipt={selected}
                transaction={transaction}
                personalExpense={personalExpense}
                suggestions={suggestions}
                personalSuggestions={personalSuggestions}
                canRecordPersonalExpense={canRecordPersonalExpense}
                onPaidPersonally={() => setDialog("personal")}
                hasTransactions={transactions.length > 0}
                onClose={() => update({ document: undefined })}
                onLink={() => setDialog("link")}
                onQuickLinkSuggested={(suggestedTx) => quickLinkSuggested(selected, suggestedTx)}
                onDismissSuggested={(suggestedTxId) => dismissSuggested(selected, suggestedTxId)}
                onUnlink={() => setDialog("unlink")}
                onMetadataChanged={(message) => {
                  setError("");
                  setNotice(message);
                }}
              />
            </div>
          )}
        </div>
        {canWriteBooks && selected && (dialog === "link" || dialog === "unlink") && (
          <ReceiptLinkDialog
            key={`${selected.id}:${dialog}`}
            receipt={selected}
            companyId={companyId}
            companyName={companyName}
            transactions={transactions}
            suggestions={dialog === "link" ? suggestions : []}
            unlink={dialog === "unlink"}
            onClose={() => setDialog(null)}
            onChanged={changed}
          />
        )}
        {canWriteBooks && dialog === "batch" && (
          <ReceiptBatchMatchDialog
            companyId={companyId}
            companyName={companyName}
            matches={matchPlan.matches}
            onClose={() => setDialog(null)}
            onLinked={(linkedCount) => {
              setDialog(null);
              if (linkedCount > 0) {
                setError("");
                setNotice(t("documents.batchMatchLinked", { count: linkedCount }));
              }
              router.refresh();
            }}
            onDismissed={() => {
              setError("");
              setNotice(t("documents.suggestionDismissed"));
              router.refresh();
            }}
          />
        )}
        {canWriteBooks &&
          canRecordPersonalExpense &&
          selected &&
          !selected.transactionId &&
          !selected.personalExpenseId &&
          dialog === "personal" && (
            <PersonalExpenseDialog
              companyId={companyId}
              companyName={companyName}
              categories={categories}
              receipt={selected}
              onClose={() => setDialog(null)}
              onRecorded={() => {
                setDialog(null);
                router.refresh();
              }}
            />
          )}
      </section>
    </CompanyPage>
  );
}
