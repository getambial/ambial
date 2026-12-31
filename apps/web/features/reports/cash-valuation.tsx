"use client";

import { deserializeMoney } from "@ambial/core/money";
import { MoneyAmount } from "@/components/money/money-amount";
import {
  Disclosure,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui";
import { t } from "@/i18n";
import { formatDate } from "@/lib/format";
import { statementProviderLabel } from "@/lib/provider-label";
import type { BalanceSheetResult } from "@/lib/reports";

type Valuation = NonNullable<BalanceSheetResult["cashValuation"]>;
const issueLabels = {
  "missing-balance": "reports.cashMissingBalance",
  "unsupported-currency": "reports.cashUnsupportedCurrency",
  "ambiguous-balance": "reports.cashAmbiguousBalance",
  "missing-rate": "reports.cashMissingRate",
} as const;

function Amount({ value }: { value: Valuation["total"] }) {
  return value ? (
    <MoneyAmount value={deserializeMoney(value)} />
  ) : (
    <span className="text-muted-foreground">{t("reports.notAvailable")}</span>
  );
}

export function CashValuation({ valuation }: { valuation: Valuation }) {
  return (
    <section className="grid gap-3" aria-label={t("reports.cashValuation")}>
      <h2>{t("reports.cashValuation")}</h2>
      <p className="text-caption text-muted-foreground">
        {t("reports.cashValuationScope", { date: formatDate(valuation.asOf) })}
      </p>
      <Table aria-label={t("reports.cashValuation")}>
        <TableBody>
          <TableRow>
            <TableCell className="font-medium">
              {t("reports.cashNetBalance", { currency: valuation.currency })}
            </TableCell>
            <TableCell align="end" className="font-medium">
              <Amount value={valuation.total} />
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>
      {valuation.total === null ? (
        <p className="text-caption text-muted-foreground">{t("reports.cashValuationIncomplete")}</p>
      ) : null}
      <Disclosure title={t("reports.cashWalletDetails")}>
        <Table aria-label={t("reports.cashWalletDetails")}>
          <TableHeader>
            <TableRow>
              <TableHead>{t("reports.wallet")}</TableHead>
              <TableHead>{t("reports.cashObservedDate")}</TableHead>
              <TableHead align="end">{t("reportDetails.originalAmount")}</TableHead>
              <TableHead align="end">
                {t("reportDetails.convertedAmount", { currency: valuation.currency })}
              </TableHead>
              <TableHead>{t("reportDetails.referenceRate")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {valuation.wallets.map((wallet) => (
              <TableRow key={wallet.id}>
                <TableCell>
                  <span className="font-medium">{wallet.account}</span>
                  <div className="text-caption text-muted-foreground">
                    {statementProviderLabel(wallet.provider)}
                  </div>
                  {wallet.issue ? (
                    <p className="text-caption text-warning">{t(issueLabels[wallet.issue])}</p>
                  ) : null}
                </TableCell>
                <TableCell>
                  {wallet.observedDate
                    ? formatDate(wallet.observedDate)
                    : t("reports.notAvailable")}
                </TableCell>
                <TableCell align="end">
                  <Amount value={wallet.amount} />
                </TableCell>
                <TableCell align="end">
                  <Amount value={wallet.converted} />
                </TableCell>
                <TableCell>
                  {wallet.rate ? (
                    <div className="grid gap-1 text-caption">
                      <a
                        href={wallet.rate.sourceUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="font-medium text-foreground underline underline-offset-4"
                      >
                        {wallet.rate.method && wallet.rate.method !== "direct"
                          ? t("reportDetails.ecbDerivedRate", {
                              date: formatDate(wallet.rate.date),
                            })
                          : t("reportDetails.ecbPublishedRate", {
                              date: formatDate(wallet.rate.date),
                            })}
                      </a>
                      <span>
                        {wallet.rate.method === "triangulated" && wallet.rate.pivotCurrency
                          ? t("reportDetails.derivedTriangulatedRateUnits", {
                              baseCurrency: wallet.rate.baseCurrency,
                              baseUnitsPerUnit: wallet.rate.baseUnitsPerUnit,
                              currency: wallet.rate.currency,
                              pivotCurrency: wallet.rate.pivotCurrency,
                            })
                          : wallet.rate.method === "inverse"
                            ? t("reportDetails.derivedRateUnits", {
                                baseCurrency: wallet.rate.baseCurrency,
                                baseUnitsPerUnit: wallet.rate.baseUnitsPerUnit,
                                currency: wallet.rate.currency,
                              })
                            : t("reportDetails.rateUnits", {
                                baseCurrency: wallet.rate.baseCurrency,
                                baseUnitsPerUnit: wallet.rate.baseUnitsPerUnit,
                                currency: wallet.rate.currency,
                              })}
                      </span>
                      {wallet.rate.method &&
                      wallet.rate.method !== "direct" &&
                      wallet.rate.legs?.length ? (
                        <span className="text-muted-foreground">
                          {wallet.rate.legs
                            .map((leg) => `1 ${leg.from} = ${leg.rate} ${leg.to}`)
                            .join(" · ")}
                        </span>
                      ) : null}
                    </div>
                  ) : !wallet.amount ? (
                    t("reports.notAvailable")
                  ) : wallet.amount.currency === valuation.currency ? (
                    t("reports.cashNoConversion")
                  ) : wallet.converted && BigInt(wallet.amount.minorUnits) === 0n ? (
                    t("reports.cashNoRateNeeded")
                  ) : (
                    t("reports.cashMissingRate")
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Disclosure>
    </section>
  );
}
