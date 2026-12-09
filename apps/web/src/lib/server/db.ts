// The console's two databases, each through its own role: the main database as `arb_console`
// (its own schema, and the engine's tables it is granted) and the item store as
// `item_console`. Neither role can write an item or a receipt, or change or remove a row the
// engine or the signing machine relies on; the grants are in each database's migrations.
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as items from "@sunshine/signer/store/schema";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

let main: pg.Pool | undefined;
let itemPool: pg.Pool | undefined;
let itemDb: ReturnType<typeof connectItems> | undefined;

/** The main database, as `arb_console`. */
export function mainPool(): pg.Pool {
  main ??= new pg.Pool({ connectionString: required("MAIN_DATABASE_URL"), max: 5 });
  return main;
}

function connectItems() {
  itemPool = new pg.Pool({ connectionString: required("ITEM_STORE_URL"), max: 5 });
  return drizzle(itemPool, { schema: items });
}

/** The item store, as `item_console`, through the signing machine's own Drizzle schema. */
export function itemStore() {
  itemDb ??= connectItems();
  return itemDb;
}

export type ItemStore = ReturnType<typeof itemStore>;

/**
 * Ends every connection of a pool. `Pool.end()` resolves once it has asked each connection to
 * end, before the connections have closed: a database dropped or restarted in that window ends
 * them itself, and the pool then raises an error nobody listens for.
 */
async function endPool(pool: pg.Pool): Promise<void> {
  let open = pool.totalCount;
  const closed = new Promise<void>((resolve) => {
    if (open === 0) resolve();
    pool.on("remove", () => {
      if (--open === 0) resolve();
    });
  });
  await pool.end();
  await closed;
}

/** Closes both pools, once every connection has closed; for tests and shutdown. */
export async function closeDatabases(): Promise<void> {
  await Promise.all([main && endPool(main), itemPool && endPool(itemPool)]);
  main = itemPool = undefined;
  itemDb = undefined;
}
