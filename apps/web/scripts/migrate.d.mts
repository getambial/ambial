import type { Pool } from "pg";

export function migrate(database: Pool): Promise<void>;
