import { t } from "@/i18n";
import { deserializeMoney } from "@ambial/core/money";
import { MoneyAmount } from "@/components/money/money-amount";
import { SummaryList } from "@/components/ui";
import type { ImportedStatementRow } from "@/lib/statement-import";

export function ImportedStatementEvidence({ row }: { row: ImportedStatementRow }) {
  return (
    <SummaryList
      items={[
        { label: t("transactions.account"), value: `${row.account} · ${row.amount.currency}` },
        {
          label: t("transactions.amount"),
          value: <MoneyAmount value={deserializeMoney(row.amount)} />,
        },
        {
          label: t("transactions.originalAmount"),
          value: <MoneyAmount value={deserializeMoney(row.originalAmount)} />,
        },
        {
          label: t("transactions.paymentAmount"),
          value: <MoneyAmount value={deserializeMoney(row.paymentAmount)} />,
        },
        {
          label: t("transactions.reportedFee"),
          value: <MoneyAmount value={deserializeMoney(row.fee)} />,
        },
        ...(row.exchangeRate
          ? [{ label: t("transactions.exchangeRate"), value: row.exchangeRate }]
          : []),
        ...(row.reference
          ? [
              {
                label: t("transactions.reference"),
                value: <span className="whitespace-pre-line break-words">{row.reference}</span>,
              },
            ]
          : []),
        {
          label: t("transactions.balanceAfterTransaction"),
          value: row.balanceMissing ? (
            t("banking.unavailable")
          ) : (
            <MoneyAmount value={deserializeMoney(row.balance)} />
          ),
        },
      ]}
    />
  );
}
