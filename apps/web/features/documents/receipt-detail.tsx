"use client";

import { t } from "@/i18n";
import { rich } from "@/i18n/rich";
import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { formatMoney } from "@/components/money/format-money";
import { PersonalReceiptDialog } from "@/features/personal-expenses/personal-receipt-dialog";
import { deserializeMoney } from "@ambial/core/money";
import { ArrowRight } from "lucide-react";
import { MoneyAmount } from "@/components/money/money-amount";
import {
  Badge,
  Button,
  ButtonLink,
  DetailPanel,
  DetailSection,
  SummaryList,
  NativeSelect,
  SearchField,
} from "@/components/ui";
import { useCompany } from "@/features/shell/shell-context";
import type { PersonalExpense } from "@/lib/personal-expenses";
import type { Receipt } from "@/lib/receipts";
import type { ReceiptMatchReason, ReceiptMatchSuggestion } from "@/lib/receipt-matching";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { formatDate } from "@/lib/format";
import { ReceiptPreview } from "./receipt-preview";

function matchReasonLabel(reason: ReceiptMatchReason): string {
  switch (reason) {
    case "exact-amount":
      return t("documents.matchReasonExactAmount");
    case "same-date":
      return t("documents.matchReasonSameDate");
    case "nearby-date":
      return t("documents.matchReasonNearbyDate");
    case "reference-match":
      return t("documents.matchReasonReference");
    case "vendor-match":
      return t("documents.matchReasonVendor");
  }
}

export function ReceiptDetail({
  receipt,
  transaction,
  personalExpense,
  personalExpenses = [],
  suggestions = [],
  canRecordPersonalExpense = false,
  onPaidPersonally,
  hasTransactions,
  onClose,
  onLink,
  onLinkSuggested,
  onUnlink,
}: {
  receipt: Receipt;
  transaction?: ImportedStatementRow;
  personalExpense?: PersonalExpense;
  personalExpenses?: PersonalExpense[];
  suggestions?: ReceiptMatchSuggestion[];
  canRecordPersonalExpense?: boolean;
  onPaidPersonally?: () => void;
  hasTransactions: boolean;
  onClose: () => void;
  onLink: () => void;
  onLinkSuggested?: (transaction: ImportedStatementRow) => void;
  onUnlink: () => void;
}) {
  const { companyId, path } = useCompany();
  const router = useRouter();
  const id = useId();
  const [choosingExpense, setChoosingExpense] = useState(false);
  const [query, setQuery] = useState("");
  const [expenseId, setExpenseId] = useState("");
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
  return (
    <>
      <DetailPanel
        className="lg:max-h-[calc(100dvh-32px)]"
        eyebrow={t("documents.receipt")}
        title={receipt.fileName}
        meta={
          <Badge tone={isLinked ? "success" : hasSuggestions ? "accent" : "neutral"}>
            {isLinked
              ? t("documents.linked")
              : hasSuggestions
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
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button
                variant={hasSuggestions ? "secondary" : "primary"}
                onClick={onLink}
                disabled={!hasTransactions}
              >
                {t("documents.findTransaction")}
              </Button>
              {canRecordPersonalExpense && onPaidPersonally && (
                <Button onClick={onPaidPersonally}>{t("documents.iPaidPersonally")}</Button>
              )}
            </div>
          )
        }
      >
        {hasSuggestions && (
          <DetailSection title={t("documents.bankTransaction")}>
            <div className="grid gap-2.5">
              <p className="text-caption text-muted-foreground">
                {t("documents.suggestedBankMatchHelp")}
              </p>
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
                    <div className="flex items-center justify-between gap-2">
                      <p className="m-0 text-caption text-muted-foreground">
                        {suggestion.reasons.map(matchReasonLabel).join(" · ")}
                      </p>
                      {onLinkSuggested && (
                        <Button
                          size="xs"
                          className="shrink-0"
                          variant={index === 0 ? "primary" : "secondary"}
                          onClick={() => onLinkSuggested(suggestion.transaction)}
                        >
                          {t("documents.linkSuggestedTransaction")}
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          </DetailSection>
        )}
        <ReceiptPreview companyId={companyId} receipt={receipt} />
        {extracted && extractedItems.length > 0 && (
          <DetailSection title={t("documents.extractedDetails")}>
            <SummaryList items={extractedItems} />
            <p className="text-caption text-muted-foreground">
              {extracted.source === "pdf-text"
                ? t("documents.extractedFromPdf")
                : t("documents.extractedFromFilename")}
            </p>
          </DetailSection>
        )}
        {!hasSuggestions && (
          <DetailSection
            title={t(personalExpense ? "documents.personalExpense" : "documents.bankTransaction")}
            action={
              personalExpense || receipt.transactionId ? (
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
                {hasTransactions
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
        {!receipt.transactionId && !receipt.personalExpenseId && personalExpenses.length > 0 && (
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
      {review && (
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
