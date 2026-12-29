import { t } from "@/i18n";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";

import { StatementImport } from "@/features/bank-accounts/statement-import";
import { getCompany } from "@/server/companies";
import { getUser } from "@/server/session";
import {
  confirmCsvStatementAction,
  confirmStatementAction,
  inspectStatementCsvAction,
  previewCsvStatementAction,
  previewStatementAction,
} from "./actions";

export const metadata: Metadata = { title: t("app.importTitle") };

export default async function StatementImportPage({
  params,
}: {
  params: Promise<{ companyId: string }>;
}) {
  const user = await getUser();
  if (!user) redirect("/app/login");
  const { companyId } = await params;
  const company = await getCompany(user.id, companyId);
  if (!company) notFound();
  return (
    <StatementImport
      key={companyId}
      companyId={companyId}
      companyName={company.name}
      actions={{
        inspect: inspectStatementCsvAction.bind(null, companyId),
        preview: previewStatementAction.bind(null, companyId),
        confirm: confirmStatementAction.bind(null, companyId),
        previewCsv: previewCsvStatementAction.bind(null, companyId),
        confirmCsv: confirmCsvStatementAction.bind(null, companyId),
      }}
    />
  );
}
