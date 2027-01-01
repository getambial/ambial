"use client";

import {
  currencies,
  currencyDecimals,
  deserializeMoney,
  isCurrency,
  moneyDecimal,
} from "@ambial/core/money";
import { ArrowRight } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import { rescanReceiptMetadata, updateReceiptMetadata } from "./receipt-client";
import { formatMoney } from "@/components/money/format-money";
import { MoneyAmount } from "@/components/money/money-amount";
import {
  Badge,
  Button,
  ButtonLink,
  DetailPanel,
  DetailSection,
  Feedback,
  NativeSelect,
  SearchField,
  SummaryList,
  TextField,
} from "@/components/ui";
import { PersonalReceiptDialog } from "@/features/personal-expenses/personal-receipt-dialog";
import { useCompany, useShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { rich } from "@/i18n/rich";
import { hasCompanyPermission } from "@/lib/company-capabilities";
import { formatDate } from "@/lib/format";
import type { PersonalExpense } from "@/lib/personal-expenses";
import type {
  PersonalExpenseReceiptSuggestion,
  ReceiptMatchSuggestion,
} from "@/lib/receipt-matching";
import type { Receipt, ReceiptDocumentKind } from "@/lib/receipts";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { matchReasonLabel } from "./match-reason-label";
import { ReceiptPreview } from "./receipt-preview";

export function ReceiptDetail({
  receipt,
  transaction,
  personalExpense,
  personalExpenses = [],
  suggestions = [],
  personalSuggestions = [],
  canRecordPersonalExpense = false,
  onPaidPersonally,
  hasTransactions,
  onClose,
  onLink,
  onQuickLinkSuggested,
  onDismissSuggested,
  onUnlink,
  onMetadataChanged,
}: {
  receipt: Receipt;
  transaction?: ImportedStatementRow;
  personalExpense?: PersonalExpense;
  personalExpenses?: PersonalExpense[];
  suggestions?: ReceiptMatchSuggestion[];
  personalSuggestions?: PersonalExpenseReceiptSuggestion[];
  canRecordPersonalExpense?: boolean;
  onPaidPersonally?: () => void;
  hasTransactions: boolean;
  onClose: () => void;
  onLink: () => void;
  onQuickLinkSuggested?: (transaction: ImportedStatementRow) => Promise<void>;
  onDismissSuggested?: (transactionId: string) => Promise<void>;
  onUnlink: () => void;
  onMetadataChanged?: (notice: string) => void;
}) {
  const { companyId, path } = useCompany();
  const { company, capabilities } = useShell();
  const canWriteBooks = hasCompanyPermission(capabilities.role, "bookkeeping.write");
  const router = useRouter();
  const id = useId();
  const [choosingExpense, setChoosingExpense] = useState(false);
  const [query, setQuery] = useState("");
  const [expenseId, setExpenseId] = useState("");
  const [linkingTxId, setLinkingTxId] = useState<string | null>(null);
  const [dismissingTxId, setDismissingTxId] = useState<string | null>(null);
  const [suggestionError, setSuggestionError] = useState("");
  const [editingMetadata, setEditingMetadata] = useState(false);
  const [savingMetadata, setSavingMetadata] = useState(false);
  const [rescanning, setRescanning] = useState(false);
  const [metadataError, setMetadataError] = useState("");
  const [documentKind, setDocumentKind] = useState<ReceiptDocumentKind>(
    receipt.extracted?.documentKind ?? "purchase",
  );
  const [supplier, setSupplier] = useState(receipt.extracted?.supplier ?? "");
  const [receiptDate, setReceiptDate] = useState(receipt.extracted?.date ?? "");
  const [currency, setCurrency] = useState<string>(
    receipt.extracted?.total?.currency ??
      receipt.extracted?.vat?.currency ??
      company.reportingCurrency ??
      "GBP",
  );
  const [totalAmount, setTotalAmount] = useState(
    receipt.extracted?.total ? moneyDecimal(deserializeMoney(receipt.extracted.total)) : "",
  );
  const [vatAmount, setVatAmount] = useState(
    receipt.extracted?.vat ? moneyDecimal(deserializeMoney(receipt.extracted.vat)) : "",
  );
  const [reference, setReference] = useState(receipt.extracted?.reference ?? "");
  const [review, setReview] = useState<{
    expense: PersonalExpense;
    mode: "link" | "unlink";
  } | null>(null);

  const choices = personalExpenses.filter((expense) =>
    [
      expense.supplier,
      expense.purpose,
      expense.date,
      formatDate(expense.date),
      expense.amount.currency,
      formatMoney(deserializeMoney(expense.amount)),
    ]
      .join(" ")
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase()),
  );
  const selectedExpense = choices.find((expense) => expense.id === expenseId);
  const extracted = receipt.extracted;
  const extractedItems = extracted
    ? [
        ...(extracted.documentKind === "refund"
          ? [{ label: t("documents.receiptType"), value: t("documents.receiptTypeRefund") }]
          : []),
        ...(extracted.supplier
          ? [{ label: t("documents.supplier"), value: extracted.supplier }]
          : []),
        ...(extracted.date
          ? [{ label: t("documents.date"), value: formatDate(extracted.date) }]
          : []),
        ...(extracted.total
          ? [
              {
                label: t("documents.extractedTotal"),
                value: <MoneyAmount value={deserializeMoney(extracted.total)} />,
              },
            ]
          : []),
        ...(extracted.vat
          ? [
              {
                label: t("documents.extractedVat"),
                value: <MoneyAmount value={deserializeMoney(extracted.vat)} />,
              },
            ]
          : []),
        ...(extracted.reference
          ? [{ label: t("documents.extractedReference"), value: extracted.reference }]
          : []),
      ]
    : [];
  const isLinked = Boolean(receipt.transactionId || receipt.personalExpenseId);
  const hasSuggestions = !isLinked && suggestions.length > 0;
  const hasPersonalSuggestions = !isLinked && personalSuggestions.length > 0;
  const actionBusy = Boolean(linkingTxId || dismissingTxId);

  function openMetadataEditor() {
    setDocumentKind(receipt.extracted?.documentKind ?? "purchase");
    setSupplier(receipt.extracted?.supplier ?? "");
    setReceiptDate(receipt.extracted?.date ?? "");
    setCurrency(
      receipt.extracted?.total?.currency ??
        receipt.extracted?.vat?.currency ??
        company.reportingCurrency ??
        "GBP",
    );
    setTotalAmount(
      receipt.extracted?.total ? moneyDecimal(deserializeMoney(receipt.extracted.total)) : "",
    );
    setVatAmount(
      receipt.extracted?.vat ? moneyDecimal(deserializeMoney(receipt.extracted.vat)) : "",
    );
    setReference(receipt.extracted?.reference ?? "");
    setMetadataError("");
    setEditingMetadata(true);
  }

  async function saveMetadata() {
    if (savingMetadata) return;
    setSavingMetadata(true);
    setMetadataError("");
    try {
      await updateReceiptMetadata(companyId, receipt.id, {
        documentKind,
        supplier,
        date: receiptDate,
        currency,
        totalAmount,
        vatAmount,
        reference,
      });
      setEditingMetadata(false);
      onMetadataChanged?.(t("documents.detailsSaved"));
      router.refresh();
    } catch (cause) {
      setMetadataError(
        cause instanceof Error ? cause.message : t("documents.theRequestFailedTryAgain"),
      );
    } finally {
      setSavingMetadata(false);
    }
  }

  async function rescanMetadata() {
    if (rescanning || savingMetadata) return;
    setRescanning(true);
    setMetadataError("");
    try {
      await rescanReceiptMetadata(companyId, receipt.id);
      setEditingMetadata(false);
      onMetadataChanged?.(t("documents.receiptRescanned"));
      router.refresh();
    } catch (cause) {
      setMetadataError(
        cause instanceof Error ? cause.message : t("documents.theRequestFailedTryAgain"),
      );
    } finally {
      setRescanning(false);
    }
  }

  async function handleQuickLink(suggestedTx: ImportedStatementRow) {
    if (!onQuickLinkSuggested || actionBusy) return;
    setLinkingTxId(suggestedTx.id);
    setSuggestionError("");
    try {
      await onQuickLinkSuggested(suggestedTx);
    } catch (cause) {
      setSuggestionError(
        cause instanceof Error ? cause.message : t("documents.theLinkCouldNotBeConfirmedRetryOr"),
      );
    } finally {
      setLinkingTxId(null);
    }
  }

  async function handleDismiss(suggestedTxId: string) {
    if (!onDismissSuggested || actionBusy) return;
    setDismissingTxId(suggestedTxId);
    setSuggestionError("");
    try {
      await onDismissSuggested(suggestedTxId);
    } catch (cause) {
      setSuggestionError(
        cause instanceof Error ? cause.message : t("documents.theRequestFailedTryAgain"),
      );
    } finally {
      setDismissingTxId(null);
    }
  }

  return (
    <>
      <DetailPanel
        className="lg:max-h-[calc(100dvh-32px)]"
        eyebrow={t("documents.receipt")}
        title={receipt.fileName}
        meta={
          <Badge
            tone={
              isLinked ? "success" : hasSuggestions || hasPersonalSuggestions ? "accent" : "neutral"
            }
          >
            {isLinked
              ? t("documents.linked")
              : hasSuggestions || hasPersonalSuggestions
                ? t("documents.matchSuggested")
                : t("documents.unmatched")}
          </Badge>
        }
        onClose={onClose}
        closeLabel={t("documents.closeDocument")}
        footer={
          receipt.personalExpenseId ? (
            <ButtonLink
              href={path(`/transactions?personalExpense=${receipt.personalExpenseId}`)}
              variant="primary"
              trailingIcon={<ArrowRight />}
            >
              {t("documents.openPersonalExpense")}
            </ButtonLink>
          ) : receipt.transactionId ? (
            <ButtonLink
              href={path(`/transactions?item=${receipt.transactionId}`)}
              variant="primary"
              trailingIcon={<ArrowRight />}
            >
              {t("documents.openTransaction")}
            </ButtonLink>
          ) : canWriteBooks ? (
            <div className="flex flex-wrap gap-2">
              <Button
                variant={hasSuggestions ? "secondary" : "primary"}
                onClick={onLink}
                disabled={!hasTransactions || actionBusy}
              >
                {t("documents.findTransaction")}
              </Button>
              {canRecordPersonalExpense && onPaidPersonally && (
                <Button disabled={actionBusy} onClick={onPaidPersonally}>
                  {t("documents.iPaidPersonally")}
                </Button>
              )}
            </div>
          ) : undefined
        }
      >
        {canWriteBooks && hasSuggestions && (
          <DetailSection title={t("documents.bankTransaction")}>
            <div className="grid gap-2.5">
              <p className="text-caption text-muted-foreground">
                {t("documents.suggestedBankMatchHelp")}
              </p>
              {suggestionError && <Feedback tone="danger" title={suggestionError} />}
              <ul className="m-0 grid list-none gap-2.5 p-0">
                {suggestions.map((suggestion, index) => (
                  <li
                    key={suggestion.transaction.id}
                    className="grid gap-2.5 rounded-md border border-border bg-subtle/40 p-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate text-body font-medium">
                          {suggestion.transaction.description}
                        </div>
                        <div className="text-caption text-muted-foreground">
                          {formatDate(suggestion.transaction.completedDate)} ·{" "}
                          {suggestion.transaction.account}
                        </div>
                      </div>
                      <div className="shrink-0 text-body font-medium tabular-nums">
                        <MoneyAmount value={deserializeMoney(suggestion.transaction.amount)} />
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="m-0 text-caption text-muted-foreground">
                        {suggestion.reasons.map(matchReasonLabel).join(" · ")}
                      </p>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {onDismissSuggested && (
                          <Button
                            size="xs"
                            variant="ghost"
                            loading={dismissingTxId === suggestion.transaction.id}
                            disabled={actionBusy}
                            onClick={() => void handleDismiss(suggestion.transaction.id)}
                          >
                            {t("documents.dismissSuggestion")}
                          </Button>
                        )}
                        {onQuickLinkSuggested && (
                          <Button
                            size="xs"
                            variant={index === 0 ? "primary" : "secondary"}
                            loading={linkingTxId === suggestion.transaction.id}
                            disabled={actionBusy}
                            onClick={() => void handleQuickLink(suggestion.transaction)}
                          >
                            {t("documents.linkSuggestedTransaction")}
                          </Button>
                        )}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          </DetailSection>
        )}
        {canWriteBooks && hasPersonalSuggestions && (
          <DetailSection title={t("documents.personalExpense")}>
            <div className="grid gap-2.5">
              <p className="text-caption text-muted-foreground">
                {t("documents.suggestedPersonalMatchHelp")}
              </p>
              <ul className="m-0 grid list-none gap-2.5 p-0">
                {personalSuggestions.map((suggestion) => (
                  <li
                    key={suggestion.expense.id}
                    className="grid gap-2.5 rounded-md border border-border bg-subtle/40 p-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate text-body font-medium">
                          {suggestion.expense.supplier}
                        </div>
                        <div className="text-caption text-muted-foreground">
                          {formatDate(suggestion.expense.date)} · {suggestion.expense.paidByName}
                        </div>
                      </div>
                      <div className="shrink-0 text-body font-medium tabular-nums">
                        <MoneyAmount value={deserializeMoney(suggestion.expense.amount)} />
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <p className="m-0 text-caption text-muted-foreground">
                        {suggestion.reasons.map(matchReasonLabel).join(" · ")}
                      </p>
                      <Button
                        size="xs"
                        variant="secondary"
                        disabled={actionBusy}
                        onClick={() => setReview({ expense: suggestion.expense, mode: "link" })}
                      >
                        {t("documents.reviewPersonalReceiptLink")}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          </DetailSection>
        )}
        <ReceiptPreview companyId={companyId} receipt={receipt} />
        <DetailSection
          title={t("documents.extractedDetails")}
          action={
            canWriteBooks && !editingMetadata ? (
              <div className="flex items-center gap-1">
                {receipt.contentType === "application/pdf" && (
                  <Button
                    size="xs"
                    variant="ghost"
                    loading={rescanning}
                    disabled={rescanning}
                    onClick={() => void rescanMetadata()}
                  >
                    {t("documents.rescanFile")}
                  </Button>
                )}
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={rescanning}
                  onClick={openMetadataEditor}
                >
                  {t("documents.editDetails")}
                </Button>
              </div>
            ) : undefined
          }
        >
          {canWriteBooks && metadataError && <Feedback tone="danger" title={metadataError} />}
          {canWriteBooks && editingMetadata ? (
            <div className="grid gap-3">
              <div className="grid gap-1.5">
                <label htmlFor={`${id}-kind`} className="text-caption font-medium">
                  {t("documents.receiptType")}
                </label>
                <NativeSelect
                  id={`${id}-kind`}
                  value={documentKind}
                  onChange={(event) =>
                    setDocumentKind(event.currentTarget.value as ReceiptDocumentKind)
                  }
                >
                  <option value="purchase">{t("documents.receiptTypePurchase")}</option>
                  <option value="refund">{t("documents.receiptTypeRefund")}</option>
                </NativeSelect>
              </div>
              <TextField
                id={`${id}-supplier`}
                label={t("documents.supplier")}
                placeholder={t("documents.supplierPlaceholder")}
                maxLength={120}
                value={supplier}
                onChange={(event) => setSupplier(event.currentTarget.value)}
              />
              <div className="grid gap-3 sm:grid-cols-2">
                <TextField
                  id={`${id}-date`}
                  type="date"
                  label={t("documents.date")}
                  value={receiptDate}
                  onChange={(event) => setReceiptDate(event.currentTarget.value)}
                />
                <div className="grid gap-1.5">
                  <label htmlFor={`${id}-currency`} className="text-caption font-medium">
                    {t("documents.currency")}
                  </label>
                  <NativeSelect
                    id={`${id}-currency`}
                    value={currency}
                    onChange={(event) => setCurrency(event.currentTarget.value)}
                  >
                    {currencies.map((code) => (
                      <option key={code} value={code}>
                        {code}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <TextField
                  id={`${id}-total`}
                  label={t("documents.extractedTotal")}
                  placeholder={
                    isCurrency(currency) && currencyDecimals(currency) === 0
                      ? "e.g. 1500"
                      : isCurrency(currency) && currencyDecimals(currency) === 3
                        ? "e.g. 12.500"
                        : t("documents.totalAmountPlaceholder")
                  }
                  value={totalAmount}
                  onChange={(event) => setTotalAmount(event.currentTarget.value)}
                />
                <TextField
                  id={`${id}-vat`}
                  label={t("documents.extractedVat")}
                  placeholder={t("documents.vatAmountPlaceholder")}
                  value={vatAmount}
                  onChange={(event) => setVatAmount(event.currentTarget.value)}
                />
              </div>
              <TextField
                id={`${id}-ref`}
                label={t("documents.extractedReference")}
                placeholder={t("documents.referencePlaceholder")}
                maxLength={64}
                value={reference}
                onChange={(event) => setReference(event.currentTarget.value)}
              />
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  size="sm"
                  disabled={savingMetadata}
                  onClick={() => {
                    setEditingMetadata(false);
                    setMetadataError("");
                  }}
                >
                  {t("documents.cancel")}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  loading={savingMetadata}
                  onClick={() => void saveMetadata()}
                >
                  {t("documents.saveDetails")}
                </Button>
              </div>
            </div>
          ) : extracted && extractedItems.length > 0 ? (
            <>
              <SummaryList items={extractedItems} />
              <p className="text-caption text-muted-foreground">
                {extracted.source === "manual"
                  ? t("documents.extractedManually")
                  : extracted.source === "pdf-text"
                    ? t("documents.extractedFromPdf")
                    : t("documents.extractedFromFilename")}
              </p>
            </>
          ) : (
            <p className="text-caption text-muted-foreground">
              {canWriteBooks
                ? t("documents.noExtractedDetails")
                : t("documents.noExtractedDetailsViewer")}
            </p>
          )}
        </DetailSection>
        {(!canWriteBooks || !hasSuggestions) && (
          <DetailSection
            title={t(personalExpense ? "documents.personalExpense" : "documents.bankTransaction")}
            action={
              canWriteBooks && (personalExpense || receipt.transactionId) ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    personalExpense
                      ? setReview({ expense: personalExpense, mode: "unlink" })
                      : onUnlink()
                  }
                >
                  {t("documents.unlinkReceipt")}
                </Button>
              ) : undefined
            }
          >
            {personalExpense ? (
              <SummaryList
                items={[
                  { label: t("documents.supplier"), value: personalExpense.supplier },
                  { label: t("documents.paidBy"), value: personalExpense.paidByName },
                  { label: t("documents.date"), value: formatDate(personalExpense.date) },
                  { label: t("documents.category"), value: personalExpense.categoryName },
                  { label: t("documents.businessPurpose"), value: personalExpense.purpose },
                  {
                    label: t("documents.amount"),
                    value: <MoneyAmount value={deserializeMoney(personalExpense.amount)} />,
                  },
                ]}
              />
            ) : transaction ? (
              <SummaryList
                items={[
                  { label: t("documents.statementLine"), value: transaction.description },
                  { label: t("documents.date"), value: formatDate(transaction.completedDate) },
                  {
                    label: t("documents.wallet"),
                    value: `${transaction.account} · ${transaction.amount.currency}`,
                  },
                  {
                    label: t("documents.amount"),
                    value: <MoneyAmount value={deserializeMoney(transaction.amount)} />,
                  },
                ]}
              />
            ) : (
              <p className="text-body text-muted-foreground">
                {!canWriteBooks
                  ? t("documents.unlinkedReceiptViewer")
                  : hasTransactions
                    ? t("documents.chooseThePaymentThisReceiptBelongsTo")
                    : rich("documents.importStatementPrompt", {
                        link: (
                          <a
                            className="text-foreground underline underline-offset-4"
                            href={path("/bank-accounts/import")}
                          >
                            {t("documents.importStatement")}
                          </a>
                        ),
                      })}
              </p>
            )}
          </DetailSection>
        )}
        {canWriteBooks &&
          !receipt.transactionId &&
          !receipt.personalExpenseId &&
          personalExpenses.length > 0 && (
            <DetailSection title={t("documents.recordedPersonalExpense")}>
              <Button size="sm" onClick={() => setChoosingExpense(!choosingExpense)}>
                {t("documents.linkRecordedExpense")}
              </Button>
              {choosingExpense && (
                <div className="grid gap-3">
                  <SearchField
                    label={t("documents.searchPersonalExpenses")}
                    placeholder={t("documents.personalExpenseSearchPlaceholder")}
                    value={query}
                    onChange={(event) => {
                      setQuery(event.currentTarget.value);
                      setExpenseId("");
                    }}
                  />
                  <label htmlFor={id} className="text-caption font-medium">
                    {t("documents.recordedPersonalExpense")}
                  </label>
                  <NativeSelect
                    id={id}
                    value={expenseId}
                    onChange={(event) => setExpenseId(event.currentTarget.value)}
                  >
                    <option value="">{t("documents.choosePersonalExpense")}</option>
                    {choices.map((expense) => (
                      <option key={expense.id} value={expense.id}>
                        {formatDate(expense.date)} · {expense.supplier} ·{" "}
                        {formatMoney(deserializeMoney(expense.amount))}
                      </option>
                    ))}
                  </NativeSelect>
                  {!choices.length && (
                    <p className="text-caption text-muted-foreground">
                      {t("documents.noPersonalExpensesFound")}
                    </p>
                  )}
                  <Button
                    size="sm"
                    disabled={!selectedExpense}
                    onClick={() => {
                      if (selectedExpense) setReview({ expense: selectedExpense, mode: "link" });
                    }}
                  >
                    {t("documents.reviewPersonalReceiptLink")}
                  </Button>
                </div>
              )}
            </DetailSection>
          )}
      </DetailPanel>
      {canWriteBooks && review && (
        <PersonalReceiptDialog
          companyId={companyId}
          expense={review.expense}
          mode={review.mode}
          receipt={receipt}
          onClose={() => setReview(null)}
          onSaved={() => {
            setReview(null);
            setChoosingExpense(false);
            router.refresh();
          }}
        />
      )}
    </>
  );
}
