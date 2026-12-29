import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

export async function migrate(database) {
  const directory = new URL("../migrations/", import.meta.url);
  const files = (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort();
  const connection = await database.connect();
  try {
    await connection.query("BEGIN");
    // Advisory lock namespace 524561: key 1 = schema migrations, key 42 = demo workspace seed.
    await connection.query("SELECT pg_advisory_xact_lock(524561, 1)");
    await connection.query(
      `CREATE TABLE IF NOT EXISTS ambial_migration (
        name text PRIMARY KEY, checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    );
    for (const file of files) {
      const sql = await readFile(new URL(file, directory), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const existing = await connection.query(
        "SELECT checksum FROM ambial_migration WHERE name = $1",
        [file],
      );
      if (existing.rows.length) {
        if (existing.rows[0].checksum !== checksum)
          throw new Error(`Applied migration changed: ${file}`);
        continue;
      }
      await connection.query(sql);
      await connection.query("INSERT INTO ambial_migration (name, checksum) VALUES ($1, $2)", [
        file,
        checksum,
      ]);
    }
    await connection.query("COMMIT");
  } catch (error) {
    await connection.query("ROLLBACK");
    throw error;
  } finally {
    connection.release();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  const database = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    await migrate(database);
    console.log("Database migrations applied.");
  } finally {
    await database.end();
  }
}
