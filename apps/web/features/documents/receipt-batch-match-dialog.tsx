"use client";

import { deserializeMoney } from "@ambial/core/money";
import { useState } from "react";
import { dismissReceiptMatch, linkReceiptBatch } from "./receipt-client";
import { MoneyAmount } from "@/components/money/money-amount";
import { Badge, Button, Dialog, Feedback } from "@/components/ui";
import { t } from "@/i18n";
import { formatDate } from "@/lib/format";
import type { PlannedReceiptMatch } from "@/lib/receipt-matching";
import { matchReasonLabel } from "./match-reason-label";

export function ReceiptBatchMatchDialog({
  companyId,
  companyName,
  matches,
  onClose,
  onLinked,
  onDismissed,
}: {
  companyId: string;
  companyName: string;
  matches: PlannedReceiptMatch[];
  onClose: () => void;
  onLinked: (linkedCount: number) => void;
  onDismissed: (receiptId: string, transactionId: string) => void;
}) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(matches.filter((match) => match.clear).map((match) => match.receipt.id)),
  );
  const [dismissedPairs, setDismissedPairs] = useState<Set<string>>(() => new Set());
  const [dismissingKey, setDismissingKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const pairKey = (match: PlannedReceiptMatch) => `${match.receipt.id}:${match.transaction.id}`;
  const visibleMatches = matches.filter((match) => !dismissedPairs.has(pairKey(match)));
  const selectedMatches = visibleMatches.filter((match) => selectedIds.has(match.receipt.id));

  function toggleMatch(receiptId: string, checked: boolean) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(receiptId);
      else next.delete(receiptId);
      return next;
    });
  }

  async function handleDismiss(match: PlannedReceiptMatch) {
    if (busy || dismissingKey) return;
    const key = pairKey(match);
    setDismissingKey(key);
    setError("");
    try {
      await dismissReceiptMatch(companyId, match.receipt.id, match.transaction.id);
      setDismissedPairs((current) => new Set(current).add(key));
      setSelectedIds((current) => {
        const next = new Set(current);
        next.delete(match.receipt.id);
        return next;
      });
      onDismissed(match.receipt.id, match.transaction.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("documents.theRequestFailedTryAgain"));
    } finally {
      setDismissingKey(null);
    }
  }

  async function handleConfirm() {
    if (busy || selectedMatches.length === 0) return;
    setBusy(true);
    setError("");
    try {
      const result = await linkReceiptBatch(
        companyId,
        selectedMatches.map((match) => ({
          receiptId: match.receipt.id,
          expectedTransactionId: match.receipt.transactionId,
          transactionId: match.transaction.id,
        })),
      );
      onLinked(result.linkedCount);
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
      title={t("documents.batchMatchTitle")}
      eyebrow={companyName}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div className="grid gap-4 p-6">
        <p className="text-body text-muted-foreground">{t("documents.batchMatchIntro")}</p>
        {error && <Feedback tone="danger" title={error} />}
        {visibleMatches.length === 0 ? (
          <p className="rounded-md border border-border bg-subtle/40 p-4 text-body text-muted-foreground">
            {t("documents.batchMatchEmpty")}
          </p>
        ) : (
          <ul className="m-0 grid max-h-[55vh] list-none gap-2.5 overflow-y-auto p-0 pr-1">
            {visibleMatches.map((match) => {
              const checked = selectedIds.has(match.receipt.id);
              const key = pairKey(match);
              const isDismissing = dismissingKey === key;
              return (
                <li
                  key={key}
                  className="grid gap-2.5 rounded-md border border-border bg-subtle/30 p-3.5"
                >
                  <div className="flex items-start gap-3">
                    <input
                      type="checkbox"
                      className="mt-1 size-4 shrink-0 accent-foreground"
                      checked={checked}
                      disabled={busy || isDismissing}
                      aria-label={`${match.receipt.fileName} -> ${match.transaction.description}`}
                      onChange={(event) =>
                        toggleMatch(match.receipt.id, event.currentTarget.checked)
                      }
                    />
                    <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
                      <div className="min-w-0">
                        <div className="truncate text-body font-medium">
                          {match.receipt.fileName}
                        </div>
                        <div className="text-caption text-muted-foreground">
                          {[
                            match.receipt.extracted?.supplier,
                            match.receipt.extracted?.date
                              ? formatDate(match.receipt.extracted.date)
                              : null,
                          ]
                            .filter(Boolean)
                            .join(" · ") || formatDate(match.receipt.uploadedAt)}
                        </div>
                        {match.receipt.extracted?.total && (
                          <div className="mt-0.5 text-caption font-medium tabular-nums text-muted-foreground">
                            <MoneyAmount value={deserializeMoney(match.receipt.extracted.total)} />
                          </div>
                        )}
                      </div>
                      <div className="min-w-0 sm:border-l sm:border-border/70 sm:pl-3">
                        <div className="truncate text-body font-medium">
                          {match.transaction.description}
                        </div>
                        <div className="text-caption text-muted-foreground">
                          {formatDate(match.transaction.completedDate)} ·{" "}
                          {match.transaction.account}
                        </div>
                        <div className="mt-0.5 text-caption font-medium tabular-nums">
                          <MoneyAmount value={deserializeMoney(match.transaction.amount)} />
                        </div>
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2 pl-7">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <Badge tone={match.clear ? "accent" : "warning"}>
                        {match.clear
                          ? t("documents.batchMatchHighConfidence")
                          : t("documents.batchMatchNeedsCheck")}
                      </Badge>
                      <span className="text-caption text-muted-foreground">
                        {match.reasons.map(matchReasonLabel).join(" · ")}
                      </span>
                    </div>
                    <Button
                      size="xs"
                      variant="ghost"
                      className="shrink-0"
                      loading={isDismissing}
                      disabled={busy || Boolean(dismissingKey)}
                      onClick={() => void handleDismiss(match)}
                    >
                      {t("documents.dismissSuggestion")}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <Button disabled={busy} onClick={onClose}>
            {t("documents.cancel")}
          </Button>
          {visibleMatches.length > 0 && (
            <Button
              variant="primary"
              loading={busy}
              disabled={selectedMatches.length === 0 || Boolean(dismissingKey)}
              onClick={() => void handleConfirm()}
            >
              {t("documents.batchMatchConfirm", { count: selectedMatches.length })}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
