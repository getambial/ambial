"use client";

import { t } from "@/i18n";

import {
  ArrowLeftRight,
  ChartColumn,
  Landmark,
  FileText,
  House,
  ReceiptText,
  Settings,
} from "lucide-react";
import { usePathname } from "next/navigation";

import { NavItemLink } from "@/components/ui/nav-item";
import { useCompany, useShell } from "@/features/shell/shell-context";

export function CompanyNavigation() {
  const { path } = useCompany();
  const { pendingReviewCount = 0 } = useShell();
  const pathname = usePathname();
  const items = [
    { href: path(), label: t("company.overview"), icon: <House />, exact: true },
    {
      href: path("/transactions"),
      label: t("company.transactions"),
      icon: <ArrowLeftRight />,
      count: pendingReviewCount > 0 ? pendingReviewCount : undefined,
      countLabel:
        pendingReviewCount > 0
          ? t("company.transactionsToReviewBadge", { count: pendingReviewCount })
          : undefined,
    },
    { href: path("/bank-accounts"), label: t("company.bankAccounts"), icon: <Landmark /> },
    { href: path("/invoices"), label: t("company.invoices"), icon: <ReceiptText /> },
    { href: path("/documents"), label: t("company.documents"), icon: <FileText /> },
    { href: path("/reports"), label: t("company.reports"), icon: <ChartColumn /> },
    { href: path("/settings"), label: t("company.settings"), icon: <Settings /> },
  ];
  return (
    <nav aria-label={t("company.companyNavigation")} className="grid gap-0.5">
      {items.map((item) => (
        <NavItemLink
          key={item.href}
          href={item.href}
          label={item.label}
          icon={item.icon}
          count={item.count}
          countLabel={item.countLabel}
          active={item.exact ? pathname === item.href : pathname.startsWith(item.href)}
        />
      ))}
    </nav>
  );
}
