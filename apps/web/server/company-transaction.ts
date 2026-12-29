import "server-only";

import type { Pool, PoolClient } from "pg";

export function companyTransaction(
  database: Pool,
  unavailable: () => Error,
  translateError: (error: unknown) => unknown = (error) => error,
) {
  return async function scoped<T>(
    userId: string,
    companyId: string,
    run: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      // FOR SHARE prevents concurrent membership revocation while the company-scoped transaction executes.
      const membership = await client.query(
        "SELECT user_id FROM company_member WHERE company_id = $1 AND user_id = $2 FOR SHARE",
        [companyId, userId],
      );
      if (!membership.rowCount) throw unavailable();
      const result = await run(client);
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
    run: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await database.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const membership = await client.query(
        "SELECT user_id FROM company_member WHERE company_id = $1 AND user_id = $2",
        [companyId, userId],
      );
      if (!membership.rowCount) throw unavailable();
      const result = await run(client);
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
