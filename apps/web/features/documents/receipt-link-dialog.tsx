"use client";

import { t } from "@/i18n";

import { deserializeMoney, moneyDecimal } from "@ambial/core/money";
import { useId, useState } from "react";
import { MoneyAmount } from "@/components/money/money-amount";
import { formatMoney } from "@/components/money/format-money";
import { Button, Dialog, Feedback, NativeSelect, SearchField, SummaryList } from "@/components/ui";
import type { Receipt } from "@/lib/receipts";
import { hasClearTopMatch, type ReceiptMatchSuggestion } from "@/lib/receipt-matching";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { formatDate } from "@/lib/format";
import { setReceiptLink } from "./receipt-client";
import { ReceiptPreview } from "./receipt-preview";

export function ReceiptLinkDialog({
  receipt,
  companyId,
  companyName,
  transactions,
  transaction,
  suggestions = [],
  unlink,
  onClose,
  onChanged,
}: {
  receipt: Receipt;
  companyId: string;
  companyName: string;
  transactions: ImportedStatementRow[];
  transaction?: ImportedStatementRow;
  suggestions?: ReceiptMatchSuggestion[];
  unlink: boolean;
  onClose: () => void;
  onChanged: (receipt: Receipt) => void;
}) {
  const selectId = useId();
  const [query, setQuery] = useState("");
  const [transactionId, setTransactionId] = useState(
    transaction?.id ??
      (hasClearTopMatch(suggestions) ? (suggestions[0]?.transaction.id ?? "") : ""),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const selected = transactions.find(
    (row) => row.id === (unlink ? receipt.transactionId : transactionId),
  );
  const suggestionRank = new Map(
    suggestions.map((suggestion, index) => [suggestion.transaction.id, index]),
  );
  const search = query.trim().toLocaleLowerCase();
  const rows = transactions
    .filter((row) =>
      [
        row.description,
        row.reference,
        row.account,
        row.completedDate,
        formatDate(row.completedDate),
        row.amount.currency,
        moneyDecimal(deserializeMoney(row.amount)),
      ]
        .join(" ")
        .toLocaleLowerCase()
        .includes(search),
    )
    .sort((a, b) => {
      const rankA = suggestionRank.get(a.id);
      const rankB = suggestionRank.get(b.id);
      if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
      if (rankA !== undefined) return -1;
      if (rankB !== undefined) return 1;
      return 0;
    });

  async function confirm() {
    if (!unlink && !selected) return;
    setBusy(true);
    setError("");
    try {
      const nextId = unlink ? null : transactionId;
      await setReceiptLink(companyId, receipt.id, receipt.transactionId, nextId);
      onChanged({ ...receipt, transactionId: nextId });
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("documents.theLinkCouldNotBeConfirmedRetryOr"),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={unlink ? t("documents.unlinkReceipt2") : t("documents.linkReceiptToATransaction")}
      eyebrow={companyName}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div className="grid gap-5 p-6">
        <p className="break-words">{receipt.fileName}</p>
        <ReceiptPreview companyId={companyId} receipt={receipt} />
        {!unlink && !transaction && (
          <>
            <SearchField
              label={t("documents.searchTransactions")}
              placeholder={t("documents.searchDescriptionDateReferenceOrAmount")}
              value={query}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
                setTransactionId("");
              }}
            />
            <label htmlFor={selectId} className="grid gap-2 text-body">
              {t("documents.bankTransaction")}
              <NativeSelect
                id={selectId}
                value={transactionId}
                onChange={(event) => setTransactionId(event.currentTarget.value)}
              >
                <option value="">{t("documents.chooseATransaction")}</option>
                {rows.map((row) => (
                  <option key={row.id} value={row.id}>
                    {formatDate(row.completedDate)} · {row.description} · {row.account} ·{" "}
                    {formatMoney(deserializeMoney(row.amount))}
                    {suggestionRank.has(row.id) ? t("documents.suggestedOptionSuffix") : ""}
                  </option>
                ))}
              </NativeSelect>
            </label>
            {rows.length === 0 && (
              <p className="text-body text-muted-foreground">
                {t("documents.noTransactionsMatchThisSearchTryAnotherSearch")}
              </p>
            )}
          </>
        )}
        {selected && (
          <SummaryList
            items={[
              { label: t("documents.company"), value: companyName },
              { label: t("documents.statementLine"), value: selected.description },
              { label: t("documents.date"), value: formatDate(selected.completedDate) },
              {
                label: t("documents.wallet"),
                value: `${selected.account} · ${selected.amount.currency}`,
              },
              {
                label: t("documents.amount"),
                value: <MoneyAmount value={deserializeMoney(selected.amount)} />,
              },
              ...(selected.originalAmount.currency !== selected.amount.currency
                ? [
                    {
                      label: t("documents.originalAmount"),
                      value: <MoneyAmount value={deserializeMoney(selected.originalAmount)} />,
                    },
                  ]
                : []),
            ]}
          />
        )}
        {unlink && (
          <p className="text-body">{t("documents.keepTheOriginalFileInDocumentsAndRemove")}</p>
        )}
        {error && <Feedback tone="danger" title={error} />}
        <div className="flex flex-wrap justify-end gap-2">
          <Button disabled={busy} onClick={onClose}>
            {t("documents.cancel")}
          </Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={!unlink && !selected}
            onClick={confirm}
          >
            {unlink ? t("documents.unlinkReceipt") : t("documents.linkReceipt")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
