// Applies the web schema's migrations; run by a human, never at startup.
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

const url = process.env.WEB_DATABASE_OWNER_URL;
if (!url) throw new Error("WEB_DATABASE_OWNER_URL is not set");
const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  await migrate(drizzle(pool), {
    migrationsFolder: new URL("../../../drizzle", import.meta.url).pathname,
    migrationsSchema: "web_migrations",
  });
  console.log("web schema migrated");
} finally {
  await pool.end();
}
