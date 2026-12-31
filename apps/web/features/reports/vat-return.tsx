"use client";

import { deserializeMoney, moneyDecimal } from "@ambial/core/money";
import { Download, Printer } from "lucide-react";
import Link from "next/link";
import { MoneyAmount } from "@/components/money/money-amount";
import {
  Badge,
  Button,
  ButtonLink,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  Feedback,
} from "@/components/ui";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useCompany } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { rich } from "@/i18n/rich";
import { csvEscape } from "@/lib/csv-safe";
import { formatDate } from "@/lib/format";
import type { UkVatReturnView, VatReturnAuditEntry, VatReturnUnratedItem } from "@/lib/vat";
import { ReportReviewWarning } from "./report-review-warning";

function formatWholePounds(pounds: string): string {
  const n = BigInt(pounds);
  const abs = n < 0n ? -n : n;
  const formatted = abs.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return n < 0n ? `-£${formatted}` : `£${formatted}`;
}

export function vatReturnCsv(report: UkVatReturnView): string {
  const money = (value: UkVatReturnView["boxes"]["box1VatDueSales"]) =>
    moneyDecimal(deserializeMoney(value));
  const incompleteReasons: string[] = [];
  if (report.missingFxItems.length > 0) {
    incompleteReasons.push(
      `${report.missingFxItems.length} missing GBP exchange ${report.missingFxItems.length === 1 ? "rate" : "rates"}`,
    );
  }
  if (report.unratedItems.length > 0) {
    incompleteReasons.push(
      `${report.unratedItems.length} unrated ${report.unratedItems.length === 1 ? "item" : "items"}`,
    );
  }
  if (report.pendingReviewCount > 0) {
    incompleteReasons.push(
      `${report.pendingReviewCount} unreviewed ${report.pendingReviewCount === 1 ? "transaction" : "transactions"}`,
    );
  }
  const status =
    incompleteReasons.length > 0
      ? `INCOMPLETE (${incompleteReasons.join("; ")}) - do not file until resolved`
      : "Complete";
  const rows: (string | { raw: string })[][] = [
    ["HMRC UK VAT Return", ""],
    ["Period from", formatDate(report.period.from)],
    ["Period to", formatDate(report.period.to)],
    ["Status", status],
    ["Box", "Description", "Amount (GBP)"],
    ["Box 1", t("reports.vatReturnBox1"), { raw: money(report.boxes.box1VatDueSales) }],
    ["Box 2", t("reports.vatReturnBox2"), { raw: money(report.boxes.box2VatDueAcquisitions) }],
    ["Box 3", t("reports.vatReturnBox3"), { raw: money(report.boxes.box3TotalVatDue) }],
    ["Box 4", t("reports.vatReturnBox4"), { raw: money(report.boxes.box4VatReclaimedCurrPeriod) }],
    ["Box 5", t("reports.vatReturnBox5"), { raw: money(report.boxes.box5NetVatDue) }],
    ["Box 6", t("reports.vatReturnBox6"), { raw: report.boxes.box6TotalValueSalesExVat }],
    ["Box 7", t("reports.vatReturnBox7"), { raw: report.boxes.box7TotalValuePurchasesExVat }],
    ["Box 8", t("reports.vatReturnBox8"), { raw: report.boxes.box8TotalValueGoodsSuppliedExVat }],
    ["Box 9", t("reports.vatReturnBox9"), { raw: report.boxes.box9TotalAcquisitionsExVat }],
  ];
  if (report.unratedItems.length > 0) {
    rows.push(
      [""],
      ["Excluded items (no VAT rate)"],
      ["Source", "Reference", "Date", "Currency", "Amount"],
      ...report.unratedItems.map((item) => [
        item.sourceKind,
        item.label,
        formatDate(item.date),
        item.amount.currency,
        { raw: money(item.amount) },
      ]),
    );
  }
  if (report.missingFxItems.length > 0) {
    rows.push(
      [""],
      ["Excluded items (missing GBP exchange rate)"],
      ["Source", "Reference", "Date", "Currency"],
      ...report.missingFxItems.map((item) => [
        item.sourceKind,
        item.label,
        formatDate(item.date),
        item.currency,
      ]),
    );
  }
  const formatCell = (cell: string | { raw: string }) =>
    typeof cell === "string" ? csvEscape(cell) : `"${cell.raw.replaceAll('"', '""')}"`;
  return `${rows.map((row) => row.map(formatCell).join(",")).join("\r\n")}\r\n`;
}

export function VatReturnActions({ report }: { report: UkVatReturnView }) {
  const hasMissingFx = report.missingFxItems.length > 0;
  const isIncomplete =
    hasMissingFx || report.unratedItems.length > 0 || report.pendingReviewCount > 0;
  function downloadCsv() {
    const csv = vatReturnCsv(report);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    const suffix = hasMissingFx ? "-incomplete" : isIncomplete ? "-draft" : "";
    link.download = `vat-return-${report.period.from}-to-${report.period.to}${suffix}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }
  return (
    <div className="flex flex-wrap items-center gap-2 print:hidden">
      <Button size="sm" variant="secondary" leadingIcon={<Download />} onClick={downloadCsv}>
        {hasMissingFx ? t("reports.vatReturnExportIncompleteCsv") : t("reports.vatReturnExportCsv")}
      </Button>
      <Button size="sm" variant="ghost" leadingIcon={<Printer />} onClick={() => window.print()}>
        {t("reports.vatReturnPrint")}
      </Button>
    </div>
  );
}

function sourceHref(
  path: (subpath?: string) => string,
  kind: VatReturnAuditEntry["sourceKind"] | VatReturnUnratedItem["sourceKind"],
  id: string,
) {
  if (kind === "invoice" || kind === "credit-note") {
    return path(`/invoices?invoice=${encodeURIComponent(id)}`);
  }
  if (kind === "personal-expense") {
    return path(`/transactions?personalExpense=${encodeURIComponent(id)}`);
  }
  return path(`/transactions?item=${encodeURIComponent(id)}`);
}

export function VatReturn({ report }: { report: UkVatReturnView }) {
  const { path } = useCompany();
  const directionLabel =
    report.direction === "payable"
      ? t("reports.vatReturnPayable")
      : report.direction === "reclaimable"
        ? t("reports.vatReturnReclaimable")
        : t("reports.vatReturnNone");

  const boxRows = [
    {
      box: "Box 1",
      label: t("reports.vatReturnBox1"),
      value: <MoneyAmount value={deserializeMoney(report.boxes.box1VatDueSales)} />,
    },
    {
      box: "Box 2",
      label: t("reports.vatReturnBox2"),
      value: <MoneyAmount value={deserializeMoney(report.boxes.box2VatDueAcquisitions)} />,
    },
    {
      box: "Box 3",
      label: t("reports.vatReturnBox3"),
      value: <MoneyAmount value={deserializeMoney(report.boxes.box3TotalVatDue)} />,
      emphasis: true,
    },
    {
      box: "Box 4",
      label: t("reports.vatReturnBox4"),
      value: <MoneyAmount value={deserializeMoney(report.boxes.box4VatReclaimedCurrPeriod)} />,
    },
    {
      box: "Box 5",
      label: t("reports.vatReturnBox5"),
      value: <MoneyAmount value={deserializeMoney(report.boxes.box5NetVatDue)} />,
      emphasis: true,
    },
    {
      box: "Box 6",
      label: t("reports.vatReturnBox6"),
      value: formatWholePounds(report.boxes.box6TotalValueSalesExVat),
      subtext: rich("reports.vatReturnExactNet", {
        amount: <MoneyAmount value={deserializeMoney(report.exactNetTotals.box6SalesNet)} />,
      }),
    },
    {
      box: "Box 7",
      label: t("reports.vatReturnBox7"),
      value: formatWholePounds(report.boxes.box7TotalValuePurchasesExVat),
      subtext: rich("reports.vatReturnExactNet", {
        amount: <MoneyAmount value={deserializeMoney(report.exactNetTotals.box7PurchasesNet)} />,
      }),
    },
    {
      box: "Box 8",
      label: t("reports.vatReturnBox8"),
      value: formatWholePounds(report.boxes.box8TotalValueGoodsSuppliedExVat),
    },
    {
      box: "Box 9",
      label: t("reports.vatReturnBox9"),
      value: formatWholePounds(report.boxes.box9TotalAcquisitionsExVat),
    },
  ];

  return (
    <div className="grid gap-6">
      {!report.vatRegistered && (
        <Feedback tone="info" title={t("reports.vatReturnNotRegisteredTitle")}>
          <p className="mb-3">{t("reports.vatReturnNotRegisteredHelp")}</p>
          <ButtonLink href={path("/settings")} size="sm" variant="secondary">
            {t("reports.vatReturnOpenSettings")}
          </ButtonLink>
        </Feedback>
      )}

      <ReportReviewWarning count={report.pendingReviewCount} period={report.period} />

      {report.unratedItems.length > 0 && (
        <Feedback
          tone="warning"
          title={t("reports.vatReturnUnratedTitle", { count: report.unratedItems.length })}
        >
          <p className="mb-2">{t("reports.vatReturnUnratedHelp")}</p>
          <ul className="m-0 grid list-none gap-1 p-0 text-caption">
            {report.unratedItems.slice(0, 10).map((item) => (
              <li key={`${item.sourceKind}-${item.id}`} className="flex items-center gap-2">
                <Link
                  href={sourceHref(path, item.sourceKind, item.id)}
                  className="font-medium underline"
                >
                  {item.label}
                </Link>
                <span className="text-muted-foreground">
                  {formatDate(item.date)} · <MoneyAmount value={deserializeMoney(item.amount)} />
                </span>
              </li>
            ))}
            {report.unratedItems.length > 10 ? (
              <li className="text-muted-foreground">
                {t("reports.vatReturnMoreItems", { count: report.unratedItems.length - 10 })}
              </li>
            ) : null}
          </ul>
        </Feedback>
      )}

      {report.missingFxItems.length > 0 && (
        <Feedback
          tone="warning"
          title={t("reports.vatReturnMissingFxTitle", { count: report.missingFxItems.length })}
        >
          <p className="mb-2">{t("reports.vatReturnMissingFxHelp")}</p>
          <ul className="m-0 grid list-none gap-1 p-0 text-caption">
            {report.missingFxItems.slice(0, 10).map((item) => (
              <li key={`${item.sourceKind}-${item.id}`} className="flex items-center gap-2">
                <Link
                  href={sourceHref(path, item.sourceKind, item.id)}
                  className="font-medium underline"
                >
                  {item.label}
                </Link>
                <span className="text-muted-foreground">
                  {formatDate(item.date)} · {item.currency}
                </span>
              </li>
            ))}
            {report.missingFxItems.length > 10 ? (
              <li className="text-muted-foreground">
                {t("reports.vatReturnMoreItems", { count: report.missingFxItems.length - 10 })}
              </li>
            ) : null}
          </ul>
        </Feedback>
      )}

      <Card
        as="div"
        className="grid divide-y divide-border sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)] sm:divide-x sm:divide-y-0"
      >
        <section className="min-w-0 p-6">
          <CardTitle className="mb-2 text-muted-foreground">{directionLabel}</CardTitle>
          <div className="text-display font-medium tabular-nums">
            <MoneyAmount value={deserializeMoney(report.boxes.box5NetVatDue)} />
          </div>
        </section>
        <section className="min-w-0 p-6">
          <CardTitle className="mb-2 text-muted-foreground">Box 3 · VAT due</CardTitle>
          <div className="text-section font-medium tabular-nums">
            <MoneyAmount value={deserializeMoney(report.boxes.box3TotalVatDue)} />
          </div>
        </section>
        <section className="min-w-0 p-6">
          <CardTitle className="mb-2 text-muted-foreground">Box 4 · VAT reclaimed</CardTitle>
          <div className="text-section font-medium tabular-nums">
            <MoneyAmount value={deserializeMoney(report.boxes.box4VatReclaimedCurrPeriod)} />
          </div>
        </section>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t("reports.vatReturnTitle")}</CardTitle>
        </CardHeader>
        <CardBody className="p-0">
          <Table
            aria-label={t("reports.vatReturnTitle")}
            containerClassName="print:overflow-visible"
          >
            <TableHeader>
              <TableRow>
                <TableHead className="w-24">{t("reports.vatReturnBox")}</TableHead>
                <TableHead>{t("reports.vatReturnDescription")}</TableHead>
                <TableHead align="end">{t("reports.vatReturnAmount")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {boxRows.map((row) => (
                <TableRow key={row.box} className={row.emphasis ? "bg-subtle/50 font-medium" : ""}>
                  <TableCell className="font-medium whitespace-nowrap">{row.box}</TableCell>
                  <TableCell>
                    <div>{row.label}</div>
                    {row.subtext ? (
                      <div className="mt-0.5 text-caption text-muted-foreground tabular-nums">
                        {row.subtext}
                      </div>
                    ) : null}
                  </TableCell>
                  <TableCell align="end" className="font-medium whitespace-nowrap tabular-nums">
                    {row.value}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t("reports.vatReturnAuditHeading")}</CardTitle>
        </CardHeader>
        <CardBody className="p-0">
          {report.entries.length === 0 ? (
            <p className="px-5 py-6 text-body text-muted-foreground">
              {t("reports.vatReturnAuditEmpty")}
            </p>
          ) : (
            <Table aria-label={t("reports.vatReturnAuditHeading")}>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("reports.date")}</TableHead>
                  <TableHead>{t("reports.source")}</TableHead>
                  <TableHead>{t("reports.vatReturnType")}</TableHead>
                  <TableHead>{t("reports.vatReturnRate")}</TableHead>
                  <TableHead align="end">{t("reports.vatReturnNetGbp")}</TableHead>
                  <TableHead align="end">{t("reports.vatReturnVatGbp")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {report.entries.map((entry) => (
                  <TableRow key={entry.id}>
                    <TableCell className="whitespace-nowrap">{formatDate(entry.date)}</TableCell>
                    <TableCell>
                      <Link
                        href={sourceHref(path, entry.sourceKind, entry.sourceId)}
                        className="font-medium hover:underline"
                      >
                        {entry.label}
                      </Link>
                      {entry.b2bExportedService ? (
                        <div className="mt-0.5 text-caption text-muted-foreground">
                          {t("reports.vatReturnB2bExportBadge")}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <Badge
                        tone={
                          entry.sourceKind === "credit-note"
                            ? "accent"
                            : entry.direction === "sale"
                              ? "success"
                              : "neutral"
                        }
                      >
                        {entry.sourceKind === "credit-note"
                          ? t("reports.vatReturnCreditNote")
                          : entry.direction === "sale"
                            ? t("reports.vatReturnSale")
                            : t("reports.vatReturnPurchase")}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <div>{entry.rateName}</div>
                      {BigInt(entry.reverseChargeVatGbp.minorUnits) > 0n ? (
                        <div className="text-caption text-muted-foreground tabular-nums">
                          {rich("reports.vatReturnReverseChargeNote", {
                            amount: (
                              <MoneyAmount value={deserializeMoney(entry.reverseChargeVatGbp)} />
                            ),
                          })}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell align="end" className="whitespace-nowrap tabular-nums">
                      <MoneyAmount value={deserializeMoney(entry.netGbp)} />
                    </TableCell>
                    <TableCell align="end" className="whitespace-nowrap tabular-nums">
                      <MoneyAmount value={deserializeMoney(entry.vatGbp)} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
