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

/** Active company parties eligible as counterparties on director-loan and personal-expense entries. */
export function eligibleDirectorLoanParties(parties: readonly CompanyParty[]): CompanyParty[] {
  return parties.filter((party) => !party.archived && DIRECTOR_LOAN_PARTY_KINDS.has(party.kind));
}

/**
 * Resolves the unambiguous default counterparty for the signed-in actor, mirroring server-side
 * resolution: the actor's own active linked party, or the sole active director/owner/shareholder
 * party when the actor has no linked party. Returns `null` when selection is required.
 */
export function defaultCounterpartyForActor(
  parties: readonly CompanyParty[],
  currentUserId?: string | null,
): CompanyParty | null {
  if (currentUserId) {
    const linked = parties.find((party) => party.linkedUserId === currentUserId);
    if (linked) {
      return linked.archived ? null : linked;
    }
  }
  const eligible = eligibleDirectorLoanParties(parties);
  return eligible.length === 1 ? (eligible[0] ?? null) : null;
}
