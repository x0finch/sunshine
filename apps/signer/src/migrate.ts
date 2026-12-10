// Applies the item store migrations. Run by a human with the owner's connection string,
// never by the signer at startup.
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

const url = process.env.ITEM_STORE_DB_ADMIN_URL;
if (!url) {
  console.error("ITEM_STORE_DB_ADMIN_URL is not set");
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  await migrate(drizzle(pool), {
    migrationsFolder: new URL("../drizzle", import.meta.url).pathname,
  });
  console.log("item store migrated");
} finally {
  await pool.end();
}
