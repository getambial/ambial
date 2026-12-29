import { t } from "@/i18n";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { BankAccountsScreen } from "@/features/bank-accounts/bank-accounts-screen";
import { listWallets, StatementImportError } from "@/server/imports/statements";
import { getUser } from "@/server/session";

export const metadata: Metadata = { title: t("app.bankAccountsTitle") };

export default async function BankAccountsPage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<{ wallet?: string | string[] }>;
}) {
  const user = await getUser();
  if (!user) redirect("/app/login");
  const { companyId } = await params;
  const wallets = await listWallets(user.id, companyId).catch((error: unknown) => {
    if (error instanceof StatementImportError && error.code === "not-found") notFound();
    throw error;
  });
  const { wallet } = await searchParams;
  return (
    <BankAccountsScreen
      companyId={companyId}
      wallets={wallets}
      selectedWalletKey={typeof wallet === "string" ? wallet : undefined}
    />
  );
}
