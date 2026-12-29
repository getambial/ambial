import type { Metadata } from "next";
import { t } from "@/i18n";
import { DocumentsScreen } from "@/features/documents/documents-screen";
import { loadTransactionWorkspace } from "../load-transaction-workspace";

export const metadata: Metadata = { title: t("app.documentsTitle") };

export default async function DocumentsPage({
  params,
}: {
  params: Promise<{ companyId: string }>;
}) {
  const { companyId } = await params;
  const workspace = await loadTransactionWorkspace(companyId);
  return <DocumentsScreen key={companyId} {...workspace} />;
}
