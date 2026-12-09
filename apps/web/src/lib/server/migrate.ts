// Applies the console schema's migrations to the main database, as the role that owns that
// schema; run by a human, after the engine's migrations, never at startup.
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

const url = process.env.CONSOLE_SCHEMA_OWNER_URL;
if (!url) throw new Error("CONSOLE_SCHEMA_OWNER_URL is not set");
const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  await migrate(drizzle(pool), {
    migrationsFolder: new URL("../../../drizzle", import.meta.url).pathname,
    migrationsSchema: "web_migrations",
  });
  console.log("console schema migrated");
} finally {
  await pool.end();
}
