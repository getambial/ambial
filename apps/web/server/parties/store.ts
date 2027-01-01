import "server-only";

import { randomUUID } from "node:crypto";
import type { CountryPackRegistry } from "@ambial/core/country";
import type { Pool, PoolClient } from "pg";
import { t } from "@/i18n/server";
import type { BusinessProfile } from "../../lib/business-profile";
import { resolvePackEntity } from "../../lib/company-capabilities";
import { countryPackRegistry } from "../../lib/country-packs";
import {
  type CompanyParty,
  type CompanyPartyKind,
  type CreateCompanyPartyInput,
  isCompanyPartyKind,
  isDirectorLoanPartyKind,
  type UpdateCompanyPartyInput,
} from "../../lib/parties";
import { companyReadOnly, companyWrite } from "../company-transaction";
import { StoreError } from "../store-error";

export class PartyStoreError extends StoreError {}

type PartyRow = {
  id: string;
  company_id: string;
  kind: CompanyPartyKind;
  display_name: string;
  linked_user_id: string | null;
  archived: boolean;
  created_at: Date;
};

function mapParty(row: PartyRow): CompanyParty {
  return {
    id: row.id,
    companyId: row.company_id,
    kind: row.kind,
    displayName: row.display_name,
    linkedUserId: row.linked_user_id,
    archived: row.archived,
    createdAt: row.created_at.toISOString(),
  };
}

export type ResolvedCompanyParty = Readonly<{
  id: string;
  displayName: string;
  linkedUserId: string | null;
}>;

function defaultPartyKind(
  profile: BusinessProfile | null | undefined,
  registry: CountryPackRegistry = countryPackRegistry,
): CompanyPartyKind {
  const entity = resolvePackEntity(profile, registry)?.entity;
  if (entity?.capabilities.ownerEquity && !entity.capabilities.directorLoan) {
    return "owner";
  }
  return "director";
}

/**
 * Seeds the founding owner's `company_party` inside the caller's transaction (idempotent).
 */
export async function seedInitialCompanyParty(
  client: PoolClient,
  companyId: string,
  userId: string,
  profile: BusinessProfile | null | undefined,
  registry: CountryPackRegistry = countryPackRegistry,
): Promise<ResolvedCompanyParty> {
  const userRes = await client.query<{ name: string | null; email: string | null }>(
    'SELECT name, email FROM "user" WHERE id = $1',
    [userId],
  );
  const rawName = userRes.rows[0]?.name?.trim() || userRes.rows[0]?.email?.trim() || "Director";
  const displayName = rawName.slice(0, 120);
  const kind = defaultPartyKind(profile, registry);

  await client.query(
    `INSERT INTO company_party (id, company_id, kind, display_name, linked_user_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (company_id, linked_user_id) WHERE linked_user_id IS NOT NULL DO NOTHING`,
    [randomUUID(), companyId, kind, displayName, userId],
  );
  const row = await client.query<{
    id: string;
    display_name: string;
    linked_user_id: string | null;
  }>(
    `SELECT id, display_name, linked_user_id
     FROM company_party
     WHERE company_id = $1 AND linked_user_id = $2`,
    [companyId, userId],
  );
  const found = row.rows[0];
  if (!found) {
    throw new PartyStoreError("validation", t("server.partyRequired"));
  }
  return {
    id: found.id,
    displayName: found.display_name,
    linkedUserId: found.linked_user_id,
  };
}

/**
 * Resolves the accounting counterparty (`company_party`) for a director-loan, personal-expense,
 * or director-loan opening-balance operation inside an active DB transaction.
 *
 * - When `requestedPartyId` is supplied, verifies it belongs to `companyId` and is not archived.
 * - When omitted, resolves the actor's own active linked party; if the actor is a delegated
 *   accountant/bookkeeper without a linked party, resolves the sole active director/owner party
 *   or fails closed when zero or multiple candidate parties exist so delegated writes never
 *   silently credit the logged-in actor or guess between directors.
 */
export async function resolveCompanyParty(
  client: PoolClient,
  companyId: string,
  actorUserId: string,
  requestedPartyId: string | undefined,
  options: { readOnly?: boolean } = {},
): Promise<ResolvedCompanyParty> {
  const lockClause = options.readOnly ? "" : " FOR SHARE";
  if (requestedPartyId !== undefined) {
    const trimmed = typeof requestedPartyId === "string" ? requestedPartyId.trim() : "";
    if (!trimmed) {
      throw new PartyStoreError("validation", t("server.partyUnavailable"));
    }
    const res = await client.query<{
      id: string;
      kind: CompanyPartyKind;
      display_name: string;
      linked_user_id: string | null;
      archived: boolean;
    }>(
      `SELECT id, kind, display_name, linked_user_id, archived
       FROM company_party
       WHERE company_id = $1 AND id = $2${lockClause}`,
      [companyId, trimmed],
    );
    const party = res.rows[0];
    if (!party || party.archived || !isDirectorLoanPartyKind(party.kind)) {
      throw new PartyStoreError("validation", t("server.partyUnavailable"));
    }
    return {
      id: party.id,
      displayName: party.display_name,
      linkedUserId: party.linked_user_id,
    };
  }

  // 1) Actor's own linked party. Never fall through if their linked party is archived or ineligible.
  const linked = await client.query<{
    id: string;
    kind: CompanyPartyKind;
    display_name: string;
    linked_user_id: string | null;
    archived: boolean;
  }>(
    `SELECT id, kind, display_name, linked_user_id, archived
     FROM company_party
     WHERE company_id = $1 AND linked_user_id = $2${lockClause}`,
    [companyId, actorUserId],
  );
  const linkedParty = linked.rows[0];
  if (linkedParty) {
    if (linkedParty.archived) {
      throw new PartyStoreError("validation", t("server.partyUnavailable"));
    }
    if (!isDirectorLoanPartyKind(linkedParty.kind)) {
      throw new PartyStoreError("validation", t("server.partyRequired"));
    }
    return {
      id: linkedParty.id,
      displayName: linkedParty.display_name,
      linkedUserId: linkedParty.linked_user_id,
    };
  }

  // 2) Legacy owner fallback: only when a company has no party records at all (e.g. direct SQL fixture),
  //    lazily create the founding owner's party on write paths. Never auto-create for delegated roles
  //    or when the company already has parties configured.
  if (!options.readOnly) {
    const anyParty = await client.query(
      "SELECT 1 FROM company_party WHERE company_id = $1 LIMIT 1",
      [companyId],
    );
    if (!anyParty.rowCount) {
      const member = await client.query<{ role: string }>(
        "SELECT role FROM company_member WHERE company_id = $1 AND user_id = $2",
        [companyId, actorUserId],
      );
      if (member.rows[0]?.role === "owner") {
        const co = await client.query<{
          country_code: string | null;
          business_type: string | null;
        }>("SELECT country_code, business_type FROM company WHERE id = $1", [companyId]);
        const profile =
          co.rows[0]?.country_code && co.rows[0]?.business_type
            ? { countryCode: co.rows[0].country_code, businessType: co.rows[0].business_type }
            : null;
        return seedInitialCompanyParty(client, companyId, actorUserId, profile);
      }
    }
  }

  // 3) Delegated bookkeeping fallback: unambiguous single active director/owner/shareholder party.
  const candidates = await client.query<{
    id: string;
    display_name: string;
    linked_user_id: string | null;
  }>(
    `SELECT id, display_name, linked_user_id
     FROM company_party
     WHERE company_id = $1
       AND NOT archived
       AND kind IN ('director', 'owner', 'shareholder')
     ORDER BY created_at, id${lockClause}`,
    [companyId],
  );
  if (candidates.rows.length === 1 && candidates.rows[0]) {
    return {
      id: candidates.rows[0].id,
      displayName: candidates.rows[0].display_name,
      linkedUserId: candidates.rows[0].linked_user_id,
    };
  }

  throw new PartyStoreError("validation", t("server.partyRequired"));
}

export function partyStore(database: Pool) {
  const unavailable = () => new PartyStoreError("not-found", t("server.companyUnavailable"));
  const forbidden = () => new PartyStoreError("validation", t("server.insufficientPermission"));
  const readOnly = companyReadOnly(database, unavailable);
  const write = companyWrite(database, unavailable, forbidden, (error) => {
    if (error instanceof Error && "code" in error && error.code === "23505") {
      return new PartyStoreError("conflict", t("server.partyLinkedUserConflict"));
    }
    return error;
  });

  return {
    async listParties(
      userId: string,
      companyId: string,
      options: { includeArchived?: boolean } = {},
    ): Promise<CompanyParty[]> {
      return readOnly(userId, companyId, async (client) => {
        const res = await client.query<PartyRow>(
          `SELECT id, company_id, kind, display_name, linked_user_id, archived, created_at
           FROM company_party
           WHERE company_id = $1 ${options.includeArchived ? "" : "AND NOT archived"}
           ORDER BY archived ASC, display_name ASC, id ASC`,
          [companyId],
        );
        return res.rows.map(mapParty);
      });
    },

    async createParty(
      userId: string,
      companyId: string,
      input: CreateCompanyPartyInput,
    ): Promise<CompanyParty> {
      if (!input || !isCompanyPartyKind(input.kind)) {
        throw new PartyStoreError("validation", t("server.partyKindInvalid"));
      }
      const displayName = typeof input.displayName === "string" ? input.displayName.trim() : "";
      if (!displayName || displayName.length > 120) {
        throw new PartyStoreError("validation", t("server.partyNameInvalid"));
      }
      const linkedUserId =
        input.linkedUserId === undefined || input.linkedUserId === null
          ? null
          : typeof input.linkedUserId === "string" && input.linkedUserId.trim()
            ? input.linkedUserId.trim()
            : null;

      return write(userId, companyId, "settings.manage", async (client) => {
        // Global lock hierarchy: company_member FOR SHARE -> company FOR SHARE -> company_party.
        if (linkedUserId) {
          const member = await client.query(
            "SELECT 1 FROM company_member WHERE company_id = $1 AND user_id = $2 FOR SHARE",
            [companyId, linkedUserId],
          );
          if (!member.rowCount) {
            throw new PartyStoreError("validation", t("server.partyLinkedUserInvalid"));
          }
        }
        await client.query("SELECT id FROM company WHERE id = $1 FOR SHARE", [companyId]);
        const id = randomUUID();
        const res = await client.query<PartyRow>(
          `INSERT INTO company_party (id, company_id, kind, display_name, linked_user_id)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id, company_id, kind, display_name, linked_user_id, archived, created_at`,
          [id, companyId, input.kind, displayName, linkedUserId],
        );
        const row = res.rows[0];
        if (!row) throw new Error("Failed to create party.");
        return mapParty(row);
      });
    },

    async updateParty(
      userId: string,
      companyId: string,
      partyId: string,
      input: UpdateCompanyPartyInput,
    ): Promise<CompanyParty> {
      if (typeof partyId !== "string" || !partyId.trim()) {
        throw new PartyStoreError("not-found", t("server.partyUnavailable"));
      }
      if (input.kind !== undefined && !isCompanyPartyKind(input.kind)) {
        throw new PartyStoreError("validation", t("server.partyKindInvalid"));
      }
      const displayName =
        input.displayName !== undefined
          ? typeof input.displayName === "string"
            ? input.displayName.trim()
            : ""
          : undefined;
      if (displayName !== undefined && (!displayName || displayName.length > 120)) {
        throw new PartyStoreError("validation", t("server.partyNameInvalid"));
      }
      if (input.archived !== undefined && typeof input.archived !== "boolean") {
        throw new PartyStoreError("validation", t("server.partyUnavailable"));
      }

      const requestedLinked =
        input.linkedUserId === undefined
          ? undefined
          : input.linkedUserId === null
            ? null
            : input.linkedUserId.trim() || null;

      return write(userId, companyId, "settings.manage", async (client) => {
        // Global lock hierarchy: company_member FOR SHARE -> company FOR SHARE -> company_party FOR UPDATE.
        if (requestedLinked) {
          const member = await client.query(
            "SELECT 1 FROM company_member WHERE company_id = $1 AND user_id = $2 FOR SHARE",
            [companyId, requestedLinked],
          );
          if (!member.rowCount) {
            throw new PartyStoreError("validation", t("server.partyLinkedUserInvalid"));
          }
        }
        await client.query("SELECT id FROM company WHERE id = $1 FOR SHARE", [companyId]);
        const currentRes = await client.query<PartyRow>(
          `SELECT id, company_id, kind, display_name, linked_user_id, archived, created_at
           FROM company_party
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [companyId, partyId],
        );
        const current = currentRes.rows[0];
        if (!current) {
          throw new PartyStoreError("not-found", t("server.partyUnavailable"));
        }
        const nextLinked = requestedLinked === undefined ? current.linked_user_id : requestedLinked;
        const updated = await client.query<PartyRow>(
          `UPDATE company_party
           SET kind = $3, display_name = $4, linked_user_id = $5, archived = $6
           WHERE company_id = $1 AND id = $2
           RETURNING id, company_id, kind, display_name, linked_user_id, archived, created_at`,
          [
            companyId,
            partyId,
            input.kind ?? current.kind,
            displayName ?? current.display_name,
            nextLinked,
            input.archived ?? current.archived,
          ],
        );
        const row = updated.rows[0];
        if (!row) throw new Error("Failed to update party.");
        return mapParty(row);
      });
    },
  };
}
