import "server-only";

import type { LinkWalletSourceInput } from "../../lib/wallets";
import { getDatabase } from "../database";
import { walletStore } from "./store";

export { ensureWalletSource, WalletStoreError, walletStore } from "./store";

export function listCompanyWallets(userId: string, companyId: string) {
  return walletStore(getDatabase()).listWallets(userId, companyId);
}

export function renameCompanyWallet(
  userId: string,
  companyId: string,
  walletId: string,
  name: string,
) {
  return walletStore(getDatabase()).renameWallet(userId, companyId, walletId, name);
}

export function linkCompanyWalletSource(
  userId: string,
  companyId: string,
  input: LinkWalletSourceInput,
) {
  return walletStore(getDatabase()).linkWalletSource(userId, companyId, input);
}
