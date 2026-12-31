export const companyPartyKinds = ["director", "shareholder", "owner", "employee", "other"] as const;

export type CompanyPartyKind = (typeof companyPartyKinds)[number];

export type CompanyParty = {
  id: string;
  companyId: string;
  kind: CompanyPartyKind;
  displayName: string;
  linkedUserId: string | null;
  archived: boolean;
  createdAt: string;
};

export type CreateCompanyPartyInput = {
  kind: CompanyPartyKind;
  displayName: string;
  linkedUserId?: string | null;
};

export type UpdateCompanyPartyInput = {
  kind?: CompanyPartyKind;
  displayName?: string;
  linkedUserId?: string | null;
  archived?: boolean;
};

export function isCompanyPartyKind(value: unknown): value is CompanyPartyKind {
  return typeof value === "string" && (companyPartyKinds as readonly string[]).includes(value);
}

const DIRECTOR_LOAN_PARTY_KINDS = new Set<CompanyPartyKind>(["director", "owner", "shareholder"]);

/** Returns true when a party kind is eligible for director-loan, personal-expense, and DLA opening balances. */
export function isDirectorLoanPartyKind(kind: CompanyPartyKind): boolean {
  return DIRECTOR_LOAN_PARTY_KINDS.has(kind);
}

/** Returns true when a party is active and eligible as a director-loan / personal-expense counterparty. */
export function isEligibleDirectorLoanParty(
  party: Pick<CompanyParty, "kind" | "archived">,
): boolean {
  return !party.archived && isDirectorLoanPartyKind(party.kind);
}

/** Active company parties eligible as counterparties on director-loan and personal-expense entries. */
export function eligibleDirectorLoanParties(parties: readonly CompanyParty[]): CompanyParty[] {
  return parties.filter(isEligibleDirectorLoanParty);
}

/**
 * Resolves the unambiguous default counterparty for the signed-in actor, mirroring server-side
 * resolution: the actor's own active eligible linked party, or the sole active eligible party
 * when the actor has no linked party at all. Returns `null` when the actor's linked party is
 * archived or ineligible (e.g. an employee), or when zero/multiple eligible parties exist.
 */
export function defaultCounterpartyForActor(
  parties: readonly CompanyParty[],
  currentUserId?: string | null,
): CompanyParty | null {
  if (currentUserId) {
    const linked = parties.find((party) => party.linkedUserId === currentUserId);
    if (linked) {
      return isEligibleDirectorLoanParty(linked) ? linked : null;
    }
  }
  const eligible = eligibleDirectorLoanParties(parties);
  return eligible.length === 1 ? (eligible[0] ?? null) : null;
}
