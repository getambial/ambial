import {
  type BillingParty,
  type Invoice,
  invoiceCurrency,
  invoiceSections,
  invoiceTaxSummary,
  lineAmount,
  sectionAmount,
} from "@ambial/core/invoices";
import {
  type Currency,
  currencyDecimals,
  type Money,
  moneyDecimal,
  negateMoney,
  parseMoney,
} from "@ambial/core/money";
import { Document, Image, Page, StyleSheet, Text, View } from "@react-pdf/renderer";

import { locale } from "@/i18n/locale";
import { formatDate } from "@/lib/format";
import type { IssuedInvoice, PublicCreditNote } from "@/lib/invoices";

// Helvetica in PDFKit uses WinAnsiEncoding (CP-1252). Currency symbols outside WinAnsi
// (e.g. ₹, ₩, ₺, zł, Kč) fall back to their 3-letter ISO code so every currency renders cleanly.
const WIN_ANSI_SAFE_PATTERN = /^[\x20-\x7e£€¥]+$/;
const MAX_PDF_LOGO_DATA_URL_LENGTH = 200_000;

const narrowFormatters = new Map<Currency, Intl.NumberFormat>();
const codeFormatters = new Map<Currency, Intl.NumberFormat>();

function getFormatter(currency: Currency, display: "narrowSymbol" | "code"): Intl.NumberFormat {
  const cache = display === "narrowSymbol" ? narrowFormatters : codeFormatters;
  const existing = cache.get(currency);
  if (existing) return existing;
  const decimals = currencyDecimals(currency);
  const created = new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
    currencyDisplay: display,
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  cache.set(currency, created);
  return created;
}

export function formatPdfMoney(value: Money): string {
  const decimal = moneyDecimal(value) as Intl.StringNumericLiteral;
  const narrow = getFormatter(value.currency, "narrowSymbol")
    .format(decimal)
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/\u2212/g, "-");
  if (WIN_ANSI_SAFE_PATTERN.test(narrow)) {
    return narrow.includes(value.currency) ? narrow : `${narrow} ${value.currency}`;
  }
  const byCode = getFormatter(value.currency, "code")
    .format(decimal)
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/\u2212/g, "-");
  return byCode.includes(value.currency) ? byCode : `${byCode} ${value.currency}`;
}

export function safePdfLogoDataUrl(logoDataUrl?: string): string | null {
  if (!logoDataUrl) return null;
  const trimmed = logoDataUrl.trim();
  if (trimmed.length > MAX_PDF_LOGO_DATA_URL_LENGTH) return null;
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(trimmed);
  if (!match?.[1] || !match[2]) return null;
  const format = match[1];
  const headerBytes = Buffer.from(match[2].slice(0, 16), "base64");
  if (format === "png") {
    const isPng =
      headerBytes.length >= 8 &&
      headerBytes[0] === 0x89 &&
      headerBytes[1] === 0x50 &&
      headerBytes[2] === 0x4e &&
      headerBytes[3] === 0x47 &&
      headerBytes[4] === 0x0d &&
      headerBytes[5] === 0x0a &&
      headerBytes[6] === 0x1a &&
      headerBytes[7] === 0x0a;
    if (!isPng) return null;
  } else {
    const isJpeg =
      headerBytes.length >= 3 &&
      headerBytes[0] === 0xff &&
      headerBytes[1] === 0xd8 &&
      headerBytes[2] === 0xff;
    if (!isJpeg) return null;
  }
  return trimmed;
}

export function safePdfFilename(fallback: string, documentNumber: string): string {
  const cleaned = documentNumber
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${cleaned || fallback}.pdf`;
}

function partyAddressLines(party?: BillingParty): Array<{ key: string; text: string }> {
  if (!party) return [];
  return [
    { key: "line1", text: party.addressLine1.trim() },
    { key: "line2", text: party.addressLine2.trim() },
    { key: "cityPostal", text: [party.city, party.postalCode].filter(Boolean).join(" ").trim() },
    { key: "country", text: party.country.trim() },
  ].filter((entry) => entry.text.length > 0);
}

const BANK_DETAIL_LABELS: ReadonlyArray<{ key: keyof BillingParty; label: string }> = [
  { key: "accountHolder", label: "Account holder" },
  { key: "bankName", label: "Bank" },
  { key: "sortCode", label: "Sort code" },
  { key: "accountNumber", label: "Account number" },
  { key: "iban", label: "IBAN" },
  { key: "bic", label: "BIC / SWIFT" },
];

// Neutral editorial ink palette aligned with Ambial's calm surface hierarchy.
const COLORS = {
  ink: "#1C1A17",
  muted: "#6B6459",
  faint: "#9B9490",
  line: "#EFEDEA",
  rule: "#E5E3E0",
};

const styles = StyleSheet.create({
  page: {
    paddingTop: 44,
    paddingBottom: 48,
    paddingHorizontal: 46,
    fontFamily: "Helvetica",
    fontSize: 10,
    color: COLORS.ink,
  },
  title: {
    fontSize: 24,
    fontFamily: "Helvetica-Bold",
    letterSpacing: -0.4,
  },
  docNumber: {
    fontSize: 10.5,
    color: COLORS.muted,
    marginTop: 3,
  },
  bizRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    marginTop: 18,
  },
  logo: {
    maxHeight: 38,
    maxWidth: 120,
    marginRight: 14,
    objectFit: "contain",
  },
  bizBody: {
    flex: 1,
  },
  bizName: {
    fontSize: 11.5,
    fontFamily: "Helvetica-Bold",
  },
  bizMetaRow: {
    flexDirection: "row",
    marginTop: 4,
    gap: 24,
  },
  bizMetaCol: {
    flexShrink: 1,
  },
  bizMetaText: {
    fontSize: 8.5,
    color: COLORS.muted,
    lineHeight: 1.4,
  },
  rule: {
    borderBottomWidth: 1,
    borderBottomColor: COLORS.rule,
    marginTop: 18,
    marginBottom: 18,
  },
  metaRow: {
    flexDirection: "row",
    gap: 20,
    marginBottom: 6,
  },
  metaCol: {
    flex: 1,
  },
  label: {
    fontSize: 7.5,
    fontFamily: "Helvetica-Bold",
    color: COLORS.faint,
    letterSpacing: 0.6,
    marginBottom: 2,
  },
  metaValue: {
    fontSize: 10,
    marginBottom: 10,
    lineHeight: 1.35,
  },
  metaStrong: {
    fontFamily: "Helvetica-Bold",
    marginBottom: 2,
  },
  metaMuted: {
    fontSize: 9,
    color: COLORS.muted,
    lineHeight: 1.4,
  },
  payField: {
    marginBottom: 6,
  },
  payKey: {
    fontSize: 8,
    color: COLORS.faint,
    marginBottom: 1,
  },
  payValue: {
    fontSize: 9.5,
    fontFamily: "Helvetica-Bold",
  },
  description: {
    fontSize: 9.5,
    color: COLORS.muted,
    lineHeight: 1.45,
    marginTop: 10,
  },
  sectionHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "baseline",
    paddingBottom: 6,
    borderBottomWidth: 1.25,
    borderBottomColor: COLORS.ink,
    marginTop: 20,
  },
  sectionTitle: {
    fontSize: 8.5,
    fontFamily: "Helvetica-Bold",
    color: COLORS.ink,
    letterSpacing: 0.5,
  },
  sectionTotal: {
    fontSize: 9,
    fontFamily: "Helvetica-Bold",
    color: COLORS.muted,
  },
  itemRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    paddingVertical: 8,
    borderBottomWidth: 0.5,
    borderBottomColor: COLORS.line,
  },
  itemMain: {
    flex: 1,
    paddingRight: 16,
  },
  itemName: {
    fontSize: 10,
    fontFamily: "Helvetica-Bold",
    lineHeight: 1.35,
  },
  itemSub: {
    fontSize: 8.5,
    color: COLORS.muted,
    marginTop: 2,
  },
  itemAmt: {
    fontSize: 10,
    fontFamily: "Helvetica-Bold",
  },
  totals: {
    marginTop: 18,
    marginLeft: "auto",
    width: 245,
  },
  totalRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    paddingVertical: 3,
  },
  totalLabel: {
    fontSize: 9.5,
    color: COLORS.muted,
  },
  totalValue: {
    fontSize: 9.5,
  },
  totalFinal: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-end",
    paddingTop: 9,
    marginTop: 5,
    borderTopWidth: 1,
    borderTopColor: COLORS.rule,
  },
  totalFinalLabel: {
    fontSize: 10.5,
    fontFamily: "Helvetica-Bold",
  },
  totalFinalValue: {
    fontSize: 16,
    fontFamily: "Helvetica-Bold",
  },
  footer: {
    marginTop: 20,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: COLORS.rule,
  },
  footerText: {
    marginTop: 5,
    fontSize: 9,
    color: COLORS.muted,
    lineHeight: 1.5,
  },
});

export type InvoicePdfInput =
  | { kind: "invoice"; record: IssuedInvoice; omitLogo?: boolean }
  | { kind: "credit-note"; record: PublicCreditNote; omitLogo?: boolean };

function resolveTaxSummary(invoice: Invoice) {
  try {
    return invoiceTaxSummary(invoice);
  } catch {
    return null;
  }
}

export function InvoicePdfDocument(input: InvoicePdfInput) {
  const isCreditNote = input.kind === "credit-note";
  const invoice = input.record.invoice;
  const documentNumber = input.record.number;
  const companyName = input.record.companyName;
  const currency = invoiceCurrency(invoice);
  const seller = invoice.seller;
  const buyer = invoice.buyer;
  const sellerName = seller?.name || companyName;
  const sellerAddressLines = partyAddressLines(seller);
  const buyerAddressLines = partyAddressLines(buyer);
  const logoSrc = input.omitLogo ? null : safePdfLogoDataUrl(seller?.logoDataUrl);
  const sections = invoiceSections(invoice);
  const taxSummary = resolveTaxSummary(invoice);

  const bankEntries =
    !isCreditNote && seller
      ? BANK_DETAIL_LABELS.map(({ key, label }) => {
          const raw = seller[key];
          return typeof raw === "string" && raw.trim() ? { label, value: raw.trim() } : null;
        }).filter((entry): entry is { label: string; value: string } => entry !== null)
      : [];

  const grossMoney = parseMoney(invoice.amount, currency);
  const displayGross = isCreditNote ? negateMoney(grossMoney) : grossMoney;
  const displayNet = taxSummary
    ? isCreditNote
      ? negateMoney(taxSummary.totalNet)
      : taxSummary.totalNet
    : null;
  const displayTax = taxSummary
    ? isCreditNote
      ? negateMoney(taxSummary.totalTax)
      : taxSummary.totalTax
    : null;
  const nonZeroTaxGroups = taxSummary
    ? taxSummary.byRate.filter((group) => group.tax.minorUnits > 0n)
    : [];

  const summaryLine = isCreditNote ? input.record.reason.trim() : invoice.description.trim();
  const paymentTerms = !isCreditNote ? seller?.paymentInstructions?.trim() || null : null;

  return (
    <Document
      title={isCreditNote ? `Credit note ${documentNumber}` : `Invoice ${documentNumber}`}
      author={sellerName}
    >
      <Page size="A4" style={styles.page}>
        {/* Document title and seller identity */}
        <Text style={styles.title}>{isCreditNote ? "CREDIT NOTE" : "INVOICE"}</Text>
        <Text style={styles.docNumber}>{documentNumber}</Text>

        <View style={styles.bizRow}>
          {logoSrc ? <Image src={logoSrc} style={styles.logo} /> : null}
          <View style={styles.bizBody}>
            <Text style={styles.bizName}>{sellerName}</Text>
            <View style={styles.bizMetaRow}>
              {sellerAddressLines.length > 0 ? (
                <View style={styles.bizMetaCol}>
                  {sellerAddressLines.map((line) => (
                    <Text key={line.key} style={styles.bizMetaText}>
                      {line.text}
                    </Text>
                  ))}
                </View>
              ) : null}
              {seller?.vatNumber || seller?.companyNumber || seller?.email ? (
                <View style={styles.bizMetaCol}>
                  {seller.vatNumber ? (
                    <Text style={styles.bizMetaText}>VAT reg. {seller.vatNumber}</Text>
                  ) : null}
                  {seller.companyNumber ? (
                    <Text style={styles.bizMetaText}>Co. reg. {seller.companyNumber}</Text>
                  ) : null}
                  {seller.email ? <Text style={styles.bizMetaText}>{seller.email}</Text> : null}
                </View>
              ) : null}
            </View>
          </View>
        </View>

        <View style={styles.rule} />

        {/* Metadata row: dates, buyer, and payment bank details */}
        <View style={styles.metaRow} wrap={false}>
          <View style={styles.metaCol}>
            {isCreditNote ? (
              <>
                <Text style={styles.label}>CREDIT NOTE DATE</Text>
                <Text style={styles.metaValue}>{formatDate(input.record.issueDate)}</Text>
                <Text style={styles.label}>ORIGINAL INVOICE</Text>
                <Text style={styles.metaValue}>
                  {input.record.originalInvoiceNumber} ({formatDate(input.record.originalIssueDate)}
                  )
                </Text>
              </>
            ) : (
              <>
                <Text style={styles.label}>INVOICE DATE</Text>
                <Text style={styles.metaValue}>{formatDate(invoice.issueDate)}</Text>
                <Text style={styles.label}>PAYMENT DUE</Text>
                <Text style={styles.metaValue}>{formatDate(invoice.dueDate)}</Text>
              </>
            )}
          </View>

          <View style={styles.metaCol}>
            <Text style={styles.label}>BILL TO</Text>
            <Text style={[styles.metaValue, styles.metaStrong]}>
              {buyer?.name || invoice.customer}
            </Text>
            {buyerAddressLines.map((line) => (
              <Text key={line.key} style={styles.metaMuted}>
                {line.text}
              </Text>
            ))}
            {buyer?.email ? <Text style={styles.metaMuted}>{buyer.email}</Text> : null}
            {buyer?.vatNumber ? (
              <Text style={styles.metaMuted}>VAT reg. {buyer.vatNumber}</Text>
            ) : null}
            {buyer?.companyNumber ? (
              <Text style={styles.metaMuted}>Co. reg. {buyer.companyNumber}</Text>
            ) : null}
          </View>

          {bankEntries.length > 0 ? (
            <View style={styles.metaCol}>
              <Text style={styles.label}>HOW TO PAY</Text>
              {bankEntries.map((entry) => (
                <View key={entry.label} style={styles.payField}>
                  <Text style={styles.payKey}>{entry.label}</Text>
                  <Text style={styles.payValue}>{entry.value}</Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>

        {summaryLine ? <Text style={styles.description}>{summaryLine}</Text> : null}

        {/* Sections and line items */}
        {sections.map((section) => (
          <View key={section.id}>
            <View style={styles.sectionHeader} wrap={false}>
              <Text style={styles.sectionTitle}>{section.title.toUpperCase()}</Text>
              <Text style={styles.sectionTotal}>
                {formatPdfMoney(sectionAmount(section, currency))}
              </Text>
            </View>
            {section.lines.map((line) => {
              const rateFormatted = formatPdfMoney(parseMoney(line.rate, currency));
              const subtitleParts = [`${line.quantity} ${line.unit} x ${rateFormatted}`];
              if (line.tax) subtitleParts.push(line.tax.name);
              return (
                <View key={line.id} style={styles.itemRow} wrap={false}>
                  <View style={styles.itemMain}>
                    <Text style={styles.itemName}>{line.description}</Text>
                    <Text style={styles.itemSub}>{subtitleParts.join(" · ")}</Text>
                  </View>
                  <Text style={styles.itemAmt}>{formatPdfMoney(lineAmount(line, currency))}</Text>
                </View>
              );
            })}
          </View>
        ))}

        {/* Totals */}
        <View style={styles.totals} wrap={false}>
          {taxSummary && displayNet && displayTax ? (
            <>
              <View style={styles.totalRow}>
                <Text style={styles.totalLabel}>
                  {isCreditNote ? "Credit subtotal (ex VAT)" : "Subtotal (ex VAT)"}
                </Text>
                <Text style={styles.totalValue}>{formatPdfMoney(displayNet)}</Text>
              </View>
              {nonZeroTaxGroups.length > 0 ? (
                nonZeroTaxGroups.map((group) => (
                  <View key={group.rate.id} style={styles.totalRow}>
                    <Text style={styles.totalLabel}>
                      {isCreditNote ? "VAT credited" : "VAT"} · {group.rate.name}
                    </Text>
                    <Text style={styles.totalValue}>
                      {formatPdfMoney(isCreditNote ? negateMoney(group.tax) : group.tax)}
                    </Text>
                  </View>
                ))
              ) : (
                <View style={styles.totalRow}>
                  <Text style={styles.totalLabel}>{isCreditNote ? "VAT credited" : "VAT"}</Text>
                  <Text style={styles.totalValue}>{formatPdfMoney(displayTax)}</Text>
                </View>
              )}
              <View style={styles.totalFinal}>
                <Text style={styles.totalFinalLabel}>
                  {isCreditNote ? "Total credit" : "Total (inc VAT)"}
                </Text>
                <Text style={styles.totalFinalValue}>{formatPdfMoney(displayGross)}</Text>
              </View>
            </>
          ) : (
            <View style={styles.totalFinal}>
              <Text style={styles.totalFinalLabel}>{isCreditNote ? "Total credit" : "Total"}</Text>
              <Text style={styles.totalFinalValue}>{formatPdfMoney(displayGross)}</Text>
            </View>
          )}
        </View>

        {/* Payment terms footer */}
        {paymentTerms ? (
          <View style={styles.footer} wrap={false}>
            <Text style={styles.label}>PAYMENT TERMS</Text>
            <Text style={styles.footerText}>{paymentTerms}</Text>
          </View>
        ) : null}
      </Page>
    </Document>
  );
}
