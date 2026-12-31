import "server-only";

import type { Pool, PoolClient } from "pg";
import { type CompanyRole, parsePersistedCompanyRole } from "../lib/company-capabilities";

export function companyTransaction(
  database: Pool,
  unavailable: () => Error,
  translateError: (error: unknown) => unknown = (error) => error,
) {
  return async function scoped<T>(
    userId: string,
    companyId: string,
    run: (client: PoolClient, role: CompanyRole) => Promise<T>,
  ): Promise<T> {
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      // FOR SHARE prevents concurrent membership revocation or role changes while the transaction executes.
      const membership = await client.query<{ user_id: string; role: string }>(
        "SELECT user_id, role FROM company_member WHERE company_id = $1 AND user_id = $2 FOR SHARE",
        [companyId, userId],
      );
      const member = membership.rows[0];
      if (!member) throw unavailable();
      const role = parsePersistedCompanyRole(member.role);
      const result = await run(client, role);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw translateError(error);
    } finally {
      client.release();
    }
  };
}

/**
 * Repeatable-read, read-only company-scoped snapshot without FOR SHARE row locks.
 */
export function companyReadOnly(
  database: Pool,
  unavailable: () => Error,
  translateError: (error: unknown) => unknown = (error) => error,
) {
  return async function scopedRead<T>(
    userId: string,
    companyId: string,
    run: (client: PoolClient, role: CompanyRole) => Promise<T>,
  ): Promise<T> {
    const client = await database.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const membership = await client.query<{ user_id: string; role: string }>(
        "SELECT user_id, role FROM company_member WHERE company_id = $1 AND user_id = $2",
        [companyId, userId],
      );
      const member = membership.rows[0];
      if (!member) throw unavailable();
      const role = parsePersistedCompanyRole(member.role);
      const result = await run(client, role);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw translateError(error);
    } finally {
      client.release();
    }
  };
}
