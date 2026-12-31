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
