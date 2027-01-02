"use client";

import { type BillingCustomer, type BillingParty, invoiceCurrency } from "@ambial/core/invoices";
import { parseMoney } from "@ambial/core/money";
import { ArrowLeft, Plus, ReceiptText } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { MoneyAmount } from "@/components/money/money-amount";
import {
  Button,
  ButtonLink,
  EmptyState,
  NativeSelect,
  PageHeader,
  PageTabs,
  SearchField,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableRowLink,
} from "@/components/ui";
import { CompanyPage } from "@/features/shell/company-page";
import { useOptionalShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { hasCompanyPermission, isActionAllowed } from "@/lib/company-capabilities";
import { formatDate } from "@/lib/format";
import type {
  InvoiceEditorDefaults,
  InvoiceEmailDeliveryRecord,
  InvoiceRecord,
  InvoiceSummary,
} from "@/lib/invoices";
import type { RecurringInvoiceSchedule } from "@/lib/recurring-invoices";
import { getCountryVatRates } from "@/lib/vat";
import type { InvoiceActions } from "./invoice-actions";
import { InvoiceDetail } from "./invoice-detail";
import { InvoiceStatus } from "./invoice-status";
import { RecurringInvoicesTab } from "./recurring-invoices-tab";

type InvoiceFilterStatus = "" | "draft" | "issued" | "paid" | "credited" | "void";
const EMPTY_DELIVERIES: InvoiceEmailDeliveryRecord[] = [];
const EMPTY_SCHEDULES: RecurringInvoiceSchedule[] = [];
const EMPTY_CUSTOMERS: BillingCustomer[] = [];

function statusOf(item: InvoiceSummary): Exclude<InvoiceFilterStatus, ""> {
  if (item.voided) return "void";
  if (item.creditNote) return "credited";
  if (item.invoice.payment) return "paid";
  if (item.invoice.issuedAt) return "issued";
  return "draft";
}

export function InvoicesScreen({
  companyId,
  companyName,
  invoices,
  recurringSchedules = EMPTY_SCHEDULES,
  defaults,
  selected,
  initialTab = "invoices",
  selectedInvoice,
  emailConfigured = false,
  emailDeliveries = EMPTY_DELIVERIES,
  actions,
}: {
  companyId: string;
  companyName: string;
  invoices: InvoiceSummary[];
  recurringSchedules?: RecurringInvoiceSchedule[];
  defaults: InvoiceEditorDefaults | null;
  selected: string | undefined;
  initialTab?: "invoices" | "recurring";
  selectedInvoice: InvoiceRecord | null;
  emailConfigured?: boolean;
  emailDeliveries?: InvoiceEmailDeliveryRecord[];
  actions: InvoiceActions;
}) {
  const router = useRouter();
  const shell = useOptionalShell();
  const canWriteInvoices = shell
    ? hasCompanyPermission(shell.capabilities.role, "invoices.write")
    : true;
  const base = `/app/companies/${companyId}/invoices`;
  const companyVatRates = getCountryVatRates(shell?.company.businessProfile?.countryCode);
  const vatRates = shell && isActionAllowed(shell.capabilities.vat.record) ? companyVatRates : [];
  const [savedInvoice, setSavedInvoice] = useState<InvoiceRecord | null>(null);
  const [schedules, setSchedules] = useState<RecurringInvoiceSchedule[]>(recurringSchedules);
  const [createRecurringOpen, setCreateRecurringOpen] = useState(false);
  const serverCustomers = defaults?.customers ?? EMPTY_CUSTOMERS;
  const [customers, setCustomers] = useState(serverCustomers);

  useEffect(() => {
    setSchedules(recurringSchedules);
  }, [recurringSchedules]);

  useEffect(() => {
    setCustomers(serverCustomers);
  }, [serverCustomers]);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<InvoiceFilterStatus>("");
  const seller: BillingParty = defaults?.seller ?? {
    name: companyName,
    email: "",
    addressLine1: "",
    addressLine2: "",
    city: "",
    postalCode: "",
    country: "United Kingdom",
  };
  const serverRecord = selectedInvoice?.id === selected ? selectedInvoice : null;
  const record =
    savedInvoice &&
    savedInvoice.id === selected &&
    (savedInvoice.version > (serverRecord?.version ?? 0) ||
      Boolean(savedInvoice.voided && !serverRecord?.voided) ||
      Boolean(savedInvoice.creditNote && !serverRecord?.creditNote))
      ? savedInvoice
      : serverRecord;
  function saved(next: InvoiceRecord) {
    setSavedInvoice(next);
    if (selected === "new") router.replace(`${base}?invoice=${next.id}`);
  }
  function customerSaved(next: BillingCustomer) {
    setCustomers((current) => [next, ...current.filter((item) => item.id !== next.id)]);
  }
  const search = query.trim().toLocaleLowerCase();
  const visibleInvoices = invoices.filter((item) => {
    if (statusFilter && statusOf(item) !== statusFilter) return false;
    if (!search) return true;
    return [
      item.invoice.customer,
      item.number ?? t("invoices.draft"),
      item.creditNote?.number,
      item.invoice.description,
      item.invoice.amount,
      invoiceCurrency(item.invoice),
    ]
      .join(" ")
      .toLocaleLowerCase()
      .includes(search);
  });
  return (
    <CompanyPage>
      {selected ? (
        <>
          <ButtonLink
            href={base}
            variant="ghost"
            size="sm"
            leadingIcon={<ArrowLeft />}
            className="mb-4 -ml-2"
          >
            {t("invoices.invoices")}
          </ButtonLink>
          {record || (selected === "new" && canWriteInvoices) ? (
            <InvoiceDetail
              key={record ? `${record.id}-${Boolean(record.invoice.issuedAt)}` : "new"}
              record={record ?? null}
              companyName={companyName}
              customers={customers}
              seller={seller}
              vatRates={vatRates}
              emailConfigured={emailConfigured}
              emailDeliveries={emailDeliveries}
              actions={actions}
              onSaved={saved}
              onCustomerSaved={customerSaved}
              onCancelNew={() => router.push(base)}
            />
          ) : (
            <EmptyState
              className="rounded-lg border border-border"
              title={t("invoices.invoiceUnavailable")}
              description={t("invoices.unavailableHelp")}
            />
          )}
        </>
      ) : (
        <div>
          <PageHeader
            title={t("invoices.invoices")}
            actions={
              canWriteInvoices ? (
                initialTab === "recurring" ? (
                  actions.createRecurring ? (
                    <Button
                      size="sm"
                      variant="primary"
                      leadingIcon={<Plus />}
                      onClick={() => setCreateRecurringOpen(true)}
                    >
                      {t("invoices.newRecurringInvoice")}
                    </Button>
                  ) : undefined
                ) : (
                  <ButtonLink
                    href={`${base}?invoice=new`}
                    size="sm"
                    variant="primary"
                    leadingIcon={<Plus />}
                  >
                    {t("invoices.newInvoice")}
                  </ButtonLink>
                )
              ) : undefined
            }
          />
          <div className="mb-5">
            <PageTabs
              label={t("invoices.invoices")}
              items={[
                {
                  href: base,
                  label: t("invoices.invoicesTab", { count: invoices.length }),
                  active: initialTab === "invoices",
                },
                {
                  href: `${base}?tab=recurring`,
                  label: t("invoices.recurringTab", { count: schedules.length }),
                  active: initialTab === "recurring",
                },
              ]}
            />
          </div>
          {initialTab === "recurring" ? (
            <RecurringInvoicesTab
              companyId={companyId}
              companyName={companyName}
              schedules={schedules}
              customers={customers}
              seller={seller}
              vatRates={vatRates}
              canWriteInvoices={canWriteInvoices}
              emailConfigured={emailConfigured}
              actions={actions}
              createDialogOpen={createRecurringOpen}
              onCreateDialogOpenChange={setCreateRecurringOpen}
              onSchedulesChange={setSchedules}
              onCustomerSaved={customerSaved}
            />
          ) : (
            <>
              {invoices.length > 0 && (
                <div className="mb-4 flex flex-wrap gap-2">
                  <SearchField
                    label={t("invoices.searchInvoices")}
                    placeholder={t("invoices.searchCustomerOrNumber")}
                    value={query}
                    onChange={(event) => setQuery(event.currentTarget.value)}
                    className="min-w-[220px] flex-1 sm:max-w-[340px]"
                  />
                  <NativeSelect
                    aria-label={t("invoices.status")}
                    value={statusFilter}
                    onChange={(event) =>
                      setStatusFilter(event.currentTarget.value as InvoiceFilterStatus)
                    }
                    className="w-auto max-w-full"
                  >
                    <option value="">{t("invoices.allStatuses")}</option>
                    <option value="draft">{t("invoices.draft")}</option>
                    <option value="issued">{t("invoices.issued")}</option>
                    <option value="paid">{t("invoices.paid")}</option>
                    <option value="credited">{t("invoices.credited")}</option>
                    <option value="void">{t("invoices.void")}</option>
                  </NativeSelect>
                </div>
              )}
              {visibleInvoices.length ? (
                <div className="rounded-lg border border-border">
                  <Table aria-label={t("invoices.invoices")}>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t("invoices.invoice")}</TableHead>
                        <TableHead className="max-sm:hidden">{t("invoices.dueDate")}</TableHead>
                        <TableHead align="end">{t("invoices.amount")}</TableHead>
                        <TableHead>{t("invoices.status")}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {visibleInvoices.map((item) => (
                        <TableRow interactive key={item.id}>
                          <TableCell>
                            <TableRowLink href={`${base}?invoice=${item.id}`} prefetch={false}>
                              {item.invoice.customer}
                            </TableRowLink>
                            <p className="text-caption text-muted-foreground">
                              {item.number ?? t("invoices.draft")}
                              {item.creditNote ? ` · ${item.creditNote.number}` : ""} ·{" "}
                              {item.invoice.description}
                            </p>
                          </TableCell>
                          <TableCell className="max-sm:hidden">
                            {formatDate(item.invoice.dueDate)}
                          </TableCell>
                          <TableCell align="end">
                            <MoneyAmount
                              value={parseMoney(item.invoice.amount, invoiceCurrency(item.invoice))}
                            />
                          </TableCell>
                          <TableCell>
                            <InvoiceStatus status={statusOf(item)} />
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ) : invoices.length > 0 ? (
                <EmptyState
                  className="rounded-lg border border-border"
                  title={t("invoices.noInvoicesMatchFilters")}
                  description={t("invoices.tryAnotherInvoiceFilter")}
                  action={
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setQuery("");
                        setStatusFilter("");
                      }}
                    >
                      {t("invoices.clearFilters")}
                    </Button>
                  }
                />
              ) : (
                <EmptyState
                  className="rounded-lg border border-border"
                  icon={<ReceiptText />}
                  title={t("invoices.noInvoicesYet")}
                  description={t("invoices.emptyInvoicesHelp")}
                  action={
                    canWriteInvoices ? (
                      <ButtonLink
                        href={`${base}?invoice=new`}
                        variant="primary"
                        leadingIcon={<Plus />}
                      >
                        {t("invoices.newInvoice")}
                      </ButtonLink>
                    ) : undefined
                  }
                />
              )}
            </>
          )}
        </div>
      )}
    </CompanyPage>
  );
}
