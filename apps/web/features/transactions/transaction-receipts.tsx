"use client";

import { deserializeMoney } from "@ambial/core/money";
import { useRouter } from "next/navigation";
import { useId, useMemo, useRef, useState } from "react";
import { MoneyAmount } from "@/components/money/money-amount";
import {
  Button,
  ButtonLink,
  DetailSection,
  Feedback,
  NativeSelect,
  SearchField,
} from "@/components/ui";
import { matchReasonLabel } from "@/features/documents/match-reason-label";
import {
  dismissReceiptMatch,
  setReceiptLink,
  uploadReceipt,
} from "@/features/documents/receipt-client";
import { ReceiptLinkDialog } from "@/features/documents/receipt-link-dialog";
import { useOptionalShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { hasCompanyPermission } from "@/lib/company-capabilities";
import { formatDate } from "@/lib/format";
import {
  hasClearTopMatch,
  suggestReceiptsForTransaction,
  type TransactionReceiptSuggestion,
} from "@/lib/receipt-matching";
import type { Receipt } from "@/lib/receipts";
import type { ImportedStatementRow } from "@/lib/statement-import";

export function TransactionReceipts({
  companyId,
  companyName,
  row,
  receipts,
  suggestions: providedSuggestions,
}: {
  companyId: string;
  companyName: string;
  row: ImportedStatementRow;
  receipts: Receipt[];
  suggestions?: TransactionReceiptSuggestion[];
}) {
  const router = useRouter();
  const shell = useOptionalShell();
  const canWriteBooks = shell
    ? hasCompanyPermission(shell.capabilities.role, "bookkeeping.write")
    : true;
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [choosing, setChoosing] = useState(false);
  const [query, setQuery] = useState("");
  const [confirmation, setConfirmation] = useState<{ receipt: Receipt; unlink: boolean } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [linkingId, setLinkingId] = useState<string | null>(null);
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const current = receipts;
  const linked = current.filter((item) => item.transactionId === row.id);
  const suggestions = useMemo(
    () =>
      linked.length === 0
        ? (providedSuggestions ?? suggestReceiptsForTransaction(row, current))
        : [],
    [linked.length, providedSuggestions, row, current],
  );
  const suggestionRank = useMemo(
    () => new Map(suggestions.map((suggestion, index) => [suggestion.receipt.id, index])),
    [suggestions],
  );
  const [receiptId, setReceiptId] = useState(() =>
    hasClearTopMatch(suggestions) ? (suggestions[0]?.receipt.id ?? "") : "",
  );
  const search = query.trim().toLocaleLowerCase();
  const available = current
    .filter(
      (item) =>
        item.transactionId === null &&
        !item.personalExpenseId &&
        [item.fileName, item.extracted?.supplier, item.extracted?.reference]
          .filter(Boolean)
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
  const selected = available.find((item) => item.id === receiptId);
  const actionBusy = busy || Boolean(linkingId || dismissingId);

  async function upload(file: File) {
    if (!canWriteBooks) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const receipt = await uploadReceipt(companyId, file);
      if (receipt.transactionId === null && !receipt.personalExpenseId)
        setConfirmation({ receipt, unlink: false });
      else setError(t("transactions.receiptAlreadyLinked"));
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("transactions.receiptUploadFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function quickLink(receipt: Receipt) {
    if (actionBusy) return;
    setLinkingId(receipt.id);
    setError("");
    setNotice("");
    try {
      await setReceiptLink(companyId, receipt.id, receipt.transactionId, row.id);
      setNotice(t("transactions.receiptLinked"));
      setChoosing(false);
      setReceiptId("");
      router.refresh();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("documents.theLinkCouldNotBeConfirmedRetryOr"),
      );
    } finally {
      setLinkingId(null);
    }
  }

  async function dismiss(receipt: Receipt) {
    if (actionBusy) return;
    setDismissingId(receipt.id);
    setError("");
    setNotice("");
    try {
      await dismissReceiptMatch(companyId, receipt.id, row.id);
      setNotice(t("transactions.receiptDismissed"));
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("documents.theRequestFailedTryAgain"));
    } finally {
      setDismissingId(null);
    }
  }

  return (
    <>
      <DetailSection title={t("transactions.receipts")}>
        {notice && <Feedback tone="success" title={notice} />}
        {error && !confirmation && <Feedback tone="danger" title={error} />}
        {linked.length ? (
          <ul className="m-0 grid list-none gap-3 p-0">
            {linked.map((receipt) => (
              <li key={receipt.id} className="grid gap-2">
                <p className="text-body break-words">{receipt.fileName}</p>
                <div className="flex flex-wrap gap-2">
                  <ButtonLink
                    size="sm"
                    href={`/app/companies/${companyId}/documents?document=${receipt.id}`}
                  >
                    {t("transactions.openReceipt")}
                  </ButtonLink>
                  {canWriteBooks && (
                    <Button
                      size="sm"
                      onClick={() => {
                        setError("");
                        setConfirmation({ receipt, unlink: true });
                      }}
                    >
                      {t("transactions.unlinkReceipt")}
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        ) : canWriteBooks && suggestions.length > 0 ? (
          <div className="grid gap-2.5">
            <p className="text-caption text-muted-foreground">
              {t("transactions.suggestedReceiptHelp")}
            </p>
            <ul className="m-0 grid list-none gap-2 p-0">
              {suggestions.map((suggestion, index) => (
                <li
                  key={suggestion.receipt.id}
                  className="grid gap-2.5 rounded-md border border-border bg-subtle/40 p-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-body font-medium">
                        {suggestion.receipt.fileName}
                      </div>
                      <div className="text-caption text-muted-foreground">
                        {[
                          suggestion.receipt.extracted?.supplier,
                          suggestion.receipt.extracted?.date
                            ? formatDate(suggestion.receipt.extracted.date)
                            : formatDate(suggestion.receipt.uploadedAt),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    </div>
                    {suggestion.receipt.extracted?.total && (
                      <div className="shrink-0 text-body font-medium tabular-nums">
                        <MoneyAmount value={deserializeMoney(suggestion.receipt.extracted.total)} />
                      </div>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="m-0 text-caption text-muted-foreground">
                      {suggestion.reasons.map(matchReasonLabel).join(" · ")}
                    </p>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="ghost"
                        loading={dismissingId === suggestion.receipt.id}
                        disabled={actionBusy}
                        onClick={() => void dismiss(suggestion.receipt)}
                      >
                        {t("documents.dismissSuggestion")}
                      </Button>
                      <Button
                        size="xs"
                        variant={index === 0 ? "primary" : "secondary"}
                        loading={linkingId === suggestion.receipt.id}
                        disabled={actionBusy}
                        onClick={() => void quickLink(suggestion.receipt)}
                      >
                        {t("documents.linkSuggestedTransaction")}
                      </Button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="text-caption text-muted-foreground">
            {t("transactions.noReceiptAttached")}
          </p>
        )}
        {canWriteBooks && (
          <>
            <input
              ref={input}
              type="file"
              accept="application/pdf,image/jpeg,image/png"
              aria-label={t("transactions.uploadReceipt")}
              className="sr-only"
              disabled={actionBusy}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void upload(file);
              }}
            />
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                loading={busy && !confirmation}
                disabled={actionBusy}
                onClick={() => input.current?.click()}
              >
                {t("transactions.uploadReceipt")}
              </Button>
              <Button
                size="sm"
                disabled={actionBusy}
                onClick={() => {
                  setChoosing(!choosing);
                  setError("");
                }}
              >
                {t("transactions.chooseFromDocuments")}
              </Button>
            </div>
          </>
        )}
        {canWriteBooks && choosing && (
          <div className="grid gap-3">
            <SearchField
              label={t("transactions.searchReceipts")}
              placeholder={t("transactions.searchFileNameOrSupplier")}
              value={query}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
                setReceiptId("");
              }}
            />
            <label htmlFor={id} className="text-caption font-medium">
              {t("transactions.unmatchedReceipt")}
            </label>
            <NativeSelect
              id={id}
              value={receiptId}
              onChange={(event) => setReceiptId(event.currentTarget.value)}
            >
              <option value="">{t("transactions.chooseAReceipt")}</option>
              {available.map((receipt) => (
                <option key={receipt.id} value={receipt.id}>
                  {receipt.fileName} · {formatDate(receipt.uploadedAt)}
                  {suggestionRank.has(receipt.id)
                    ? t("transactions.suggestedReceiptOptionSuffix")
                    : ""}
                </option>
              ))}
            </NativeSelect>
            {!available.length && (
              <p className="text-caption text-muted-foreground">
                {t("transactions.noUnmatchedReceiptsFound")}
              </p>
            )}
            <Button
              size="sm"
              disabled={!selected || actionBusy}
              onClick={() => {
                if (selected) {
                  setError("");
                  setConfirmation({ receipt: selected, unlink: false });
                }
              }}
            >
              {t("transactions.reviewReceiptLink")}
            </Button>
          </div>
        )}
      </DetailSection>
      {canWriteBooks && confirmation && (
        <ReceiptLinkDialog
          receipt={confirmation.receipt}
          companyId={companyId}
          companyName={companyName}
          transactions={[row]}
          transaction={row}
          unlink={confirmation.unlink}
          onClose={() => setConfirmation(null)}
          onChanged={() => {
            setNotice(
              confirmation.unlink
                ? t("transactions.receiptUnlinked")
                : t("transactions.receiptLinked"),
            );
            setConfirmation(null);
            setChoosing(false);
            setReceiptId("");
            router.refresh();
          }}
        />
      )}
    </>
  );
}
