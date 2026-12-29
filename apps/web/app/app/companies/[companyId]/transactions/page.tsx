import type { Metadata } from "next";
import { t } from "@/i18n";
import { TransactionsScreen } from "@/features/transactions/transactions-screen";
import { loadTransactionWorkspace } from "../load-transaction-workspace";

export const metadata: Metadata = { title: t("app.transactionsTitle") };

export default async function TransactionsPage({
  params,
}: {
  params: Promise<{ companyId: string }>;
}) {
  const { companyId } = await params;
  const workspace = await loadTransactionWorkspace(companyId);
  return <TransactionsScreen key={companyId} companyId={companyId} {...workspace} />;
}
