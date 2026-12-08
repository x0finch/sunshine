// Applies the signer's own database migrations (drizzle-signer). Run by a human with the
// owner's connection string, never by the signer at startup.
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { MIGRATIONS } from "./db.ts";

const url = process.env.SIGNER_DB_OWNER_URL;
if (!url) {
  console.error("SIGNER_DB_OWNER_URL is not set");
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS });
  console.log("signer database migrated");
} finally {
  await pool.end();
}
