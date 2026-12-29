import "server-only";

import type {
  MatchStripePayoutInput,
  ReverseStripePayoutMatchInput,
} from "../../lib/stripe-payouts";
import { getDatabase } from "../database";
import { stripePayoutStore } from "./store";

export { StripePayoutError } from "./store";

export function previewStripePayouts(userId: string, companyId: string, input: string) {
  return stripePayoutStore(getDatabase()).previewPayouts(userId, companyId, input);
}

export function confirmStripePayouts(
  userId: string,
  companyId: string,
  input: string,
  fileHash: string,
) {
  return stripePayoutStore(getDatabase()).confirmPayouts(userId, companyId, input, fileHash);
}

export function listStripePayoutBatches(userId: string, companyId: string) {
  return stripePayoutStore(getDatabase()).listPayoutBatches(userId, companyId);
}

export function listStripePayoutCandidates(
  userId: string,
  companyId: string,
  transactionId: string,
) {
  return stripePayoutStore(getDatabase()).listPayoutCandidates(userId, companyId, transactionId);
}

export function matchStripePayout(
  userId: string,
  companyId: string,
  input: MatchStripePayoutInput,
) {
  return stripePayoutStore(getDatabase()).matchPayout(userId, companyId, input);
}

export function reverseStripePayoutMatch(
  userId: string,
  companyId: string,
  input: ReverseStripePayoutMatchInput,
) {
  return stripePayoutStore(getDatabase()).reversePayoutMatch(userId, companyId, input);
}
