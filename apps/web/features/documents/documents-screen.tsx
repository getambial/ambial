"use client";

import { t } from "@/i18n";

import { deserializeMoney } from "@ambial/core/money";
import { FileText, Upload } from "lucide-react";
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
import { CompanyPage } from "@/features/shell/company-page";
import { supportsDirectorLoan } from "@/lib/business-profile";
import { useShell, useCompany } from "@/features/shell/shell-context";
import { PersonalExpenseDialog } from "@/features/personal-expenses/personal-expense-dialog";
import type { ExpenseCategoryChoice } from "@/lib/expenses";
import type { PersonalExpense } from "@/lib/personal-expenses";
import type { Receipt } from "@/lib/receipts";
import { suggestTransactionsForReceipt } from "@/lib/receipt-matching";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { formatDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { uploadReceipt } from "./receipt-client";
import { ReceiptLinkDialog } from "./receipt-link-dialog";
import { ReceiptDetail } from "./receipt-detail";

const filters = [
  { id: "all", label: t("documents.allDocuments") },
  { id: "linked", label: t("documents.linked") },
  { id: "unmatched", label: t("documents.unmatched") },
] as const;

export function DocumentsScreen({
  receipts,
  transactions,
  categories = [],
  personalExpenses = [],
}: {
  receipts: Receipt[];
  transactions: ImportedStatementRow[];
  categories?: ExpenseCategoryChoice[];
  personalExpenses?: PersonalExpense[];
}) {
  const { companyId, companyName } = useCompany();
  const { company } = useShell();
  const canRecordPersonalExpense = supportsDirectorLoan(company.businessProfile);
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const inputRef = useRef<HTMLInputElement>(null);
  const uploading = useRef(false);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [dialog, setDialog] = useState<"link" | "unlink" | "personal" | null>(null);
  const [preselectedTransaction, setPreselectedTransaction] = useState<
    ImportedStatementRow | undefined
  >(undefined);
  const query = params.get("q") ?? "";
  const filterParam = params.get("filter");
  const filter = filters.some((option) => option.id === filterParam) ? filterParam : "all";
  const selectedId = params.get("document");
  const merged = [...receipts].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  const rows = merged.filter((receipt) => {
    if (filter === "linked" && !receipt.transactionId && !receipt.personalExpenseId) return false;
    if (filter === "unmatched" && (receipt.transactionId || receipt.personalExpenseId))
      return false;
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
  const linkedTransactionIds = useMemo(
    () =>
      new Set(
        receipts.flatMap((receipt) => (receipt.transactionId ? [receipt.transactionId] : [])),
      ),
    [receipts],
  );
  const suggestionsByReceiptId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof suggestTransactionsForReceipt>>();
    for (const receipt of receipts) {
      if (receipt.transactionId || receipt.personalExpenseId) continue;
      const matches = suggestTransactionsForReceipt(receipt, transactions, linkedTransactionIds);
      if (matches.length > 0) map.set(receipt.id, matches);
    }
    return map;
  }, [receipts, transactions, linkedTransactionIds]);
  const suggestions = selected ? (suggestionsByReceiptId.get(selected.id) ?? []) : [];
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
    setPreselectedTransaction(undefined);
    router.replace(href(changes), { scroll: false });
  }
  function changed(receipt: Receipt) {
    setDialog(null);
    setPreselectedTransaction(undefined);
    setNotice(
      receipt.transactionId ? t("documents.receiptLinked") : t("documents.receiptUnlinked"),
    );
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
          void upload(Array.from(event.dataTransfer.files));
        }}
        className={cn(
          "rounded-lg transition-colors",
          dragging && "outline-2 outline-dashed outline-offset-4 outline-primary",
        )}
      >
        <PageHeader
          title={t("documents.documents")}
          actions={
            <Button
              size="sm"
              variant="primary"
              loading={busy}
              leadingIcon={<Upload />}
              onClick={() => inputRef.current?.click()}
            >
              {t("documents.uploadReceipts")}
            </Button>
          }
        />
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
                    : t("documents.dropPdfJpgOrPngFilesHereOr")
                }
                action={
                  merged.length ? (
                    <ButtonLink href={href({ q: undefined, filter: undefined })} scroll={false}>
                      {t("documents.clearFilters")}
                    </ButtonLink>
                  ) : (
                    <Button
                      variant="primary"
                      disabled={busy}
                      leadingIcon={<Upload />}
                      onClick={() => inputRef.current?.click()}
                    >
                      {t("documents.uploadReceipts")}
                    </Button>
                  )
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
                      const hasSuggestion = !isLinked && suggestionsByReceiptId.has(receipt.id);
                      const extractedSummary = [
                        receipt.extracted?.supplier,
                        receipt.extracted?.date ? formatDate(receipt.extracted.date) : null,
                      ]
                        .filter(Boolean)
                        .join(" · ");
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
                            <div className="text-caption text-muted-foreground">
                              {linked
                                ? t("documents.transactionDescriptionDate", {
                                    description: linked.description,
                                    date: formatDate(linked.completedDate),
                                  })
                                : personal
                                  ? t("documents.personallyPaidDescription", {
                                      supplier: personal.supplier,
                                      date: formatDate(personal.date),
                                    })
                                  : extractedSummary || null}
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
                            <Badge
                              tone={isLinked ? "success" : hasSuggestion ? "accent" : "neutral"}
                            >
                              {isLinked
                                ? t("documents.linked")
                                : hasSuggestion
                                  ? t("documents.matchSuggested")
                                  : t("documents.unmatched")}
                            </Badge>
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
                personalExpenses={personalExpenses.filter((expense) => !expense.reversal)}
                receipt={selected}
                transaction={transaction}
                personalExpense={personalExpense}
                suggestions={suggestions}
                canRecordPersonalExpense={canRecordPersonalExpense}
                onPaidPersonally={() => {
                  setPreselectedTransaction(undefined);
                  setDialog("personal");
                }}
                hasTransactions={transactions.length > 0}
                onClose={() => update({ document: undefined })}
                onLink={() => {
                  setPreselectedTransaction(undefined);
                  setDialog("link");
                }}
                onLinkSuggested={(suggestedTx) => {
                  setPreselectedTransaction(suggestedTx);
                  setDialog("link");
                }}
                onUnlink={() => {
                  setPreselectedTransaction(undefined);
                  setDialog("unlink");
                }}
              />
            </div>
          )}
        </div>
        {selected && (dialog === "link" || dialog === "unlink") && (
          <ReceiptLinkDialog
            key={`${selected.id}:${dialog}:${preselectedTransaction?.id ?? ""}`}
            receipt={selected}
            companyId={companyId}
            companyName={companyName}
            transactions={transactions}
            transaction={dialog === "link" ? preselectedTransaction : undefined}
            suggestions={dialog === "link" ? suggestions : []}
            unlink={dialog === "unlink"}
            onClose={() => {
              setDialog(null);
              setPreselectedTransaction(undefined);
            }}
            onChanged={changed}
          />
        )}
        {selected &&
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
