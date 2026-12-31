import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { BankAccountsScreen } from "@/features/bank-accounts/bank-accounts-screen";
import { t } from "@/i18n";
import {
  BankSyncError,
  isSharedDemoWorkspace,
  listAvailableConnectors,
  listBankConnections,
} from "@/server/bank-sync";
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
  const [wallets, connections, sharedDemo] = await Promise.all([
    listWallets(user.id, companyId),
    listBankConnections(user.id, companyId),
    isSharedDemoWorkspace(user.id, companyId),
  ]).catch((error: unknown) => {
    if (
      (error instanceof StatementImportError || error instanceof BankSyncError) &&
      error.code === "not-found"
    ) {
      notFound();
    }
    throw error;
  });
  const connectors = sharedDemo ? [] : listAvailableConnectors();
  const schedulerDisabled = process.env.AMBIAL_DISABLE_BANK_SYNC_SCHEDULER === "true";
  const { wallet } = await searchParams;
  return (
    <BankAccountsScreen
      companyId={companyId}
      wallets={wallets}
      connections={connections}
      connectors={connectors}
      schedulerDisabled={schedulerDisabled}
      selectedWalletKey={typeof wallet === "string" ? wallet : undefined}
    />
  );
}
