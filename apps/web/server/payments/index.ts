import "server-only";

import type { MatchPaymentInput } from "../../lib/payments";
import { getDatabase } from "../database";
import { paymentStore } from "./store";

export { PaymentMatchError } from "./store";

export function listPaymentCandidates(userId: string, companyId: string, transactionId: string) {
  return paymentStore(getDatabase()).listPaymentCandidates(userId, companyId, transactionId);
}

export function matchPayment(userId: string, companyId: string, input: MatchPaymentInput) {
  return paymentStore(getDatabase()).matchPayment(userId, companyId, input);
}

export function reversePaymentMatch(
  userId: string,
  companyId: string,
  input: { transactionId: string; evidenceHash: string; matchId: string; reason: string },
) {
  return paymentStore(getDatabase()).reversePaymentMatch(userId, companyId, input);
}
