import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

/** A fresh, migrated item store; the caller drops it with the returned function. */
export function freshStore(): Promise<{ url: string; drop: () => Promise<void> }> {
  return freshDatabase("items_test", new URL("../../drizzle", import.meta.url).pathname);
}

/** A fresh, migrated signer database (drizzle-signer), on the same server as the item store. */
export function freshSignerDb(): Promise<{ url: string; drop: () => Promise<void> }> {
  return freshDatabase("signer_test", new URL("../../drizzle-signer", import.meta.url).pathname);
}

let made = 0;

async function freshDatabase(
  prefix: string,
  migrationsFolder: string,
): Promise<{ url: string; drop: () => Promise<void> }> {
  const admin = process.env.ITEM_STORE_TEST_URL;
  if (!admin) throw new Error("ITEM_STORE_TEST_URL is not set");
  const name = `${prefix}_${process.pid}_${Date.now()}_${made++}`;
  const root = new pg.Client({ connectionString: admin });
  await root.connect();
  await root.query(`CREATE DATABASE ${name}`);
  await root.end();
  const url = new URL(admin);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 1 });
  await migrate(drizzle(pool), { migrationsFolder });
  await pool.end();
  return {
    url: url.toString(),
    drop: async () => {
      const c = new pg.Client({ connectionString: admin });
      await c.connect();
      await c.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await c.end();
    },
  };
}

/** Runs one statement as the given account, the way that component would connect. */
export async function asRole(url: string, role: string, sql: string, args: unknown[] = []) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(`SET ROLE ${role}`);
    return await c.query(sql, args);
  } finally {
    await c.end();
  }
}
