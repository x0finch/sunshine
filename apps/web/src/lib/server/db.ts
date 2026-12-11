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

/**
 * Whether a query failed because its connection was gone: the database or a network hop dropped
 * it, usually while it sat in the pool. The error does not say whether the statement reached
 * the server first.
 */
export function deadConnection(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = (e as { code?: unknown }).code;
  if (code === "ECONNRESET" || code === "EPIPE" || code === "ETIMEDOUT") return true;
  return /^Connection terminated|is not queryable/.test(e.message);
}

/** Whether a statement only reads, so that sending it a second time changes nothing. */
function reads(query: unknown): boolean {
  const text = typeof query === "string" ? query : (query as { text?: unknown } | null)?.text;
  return typeof text === "string" && /^\s*select\b/i.test(text);
}

/**
 * The console's pool. On Fly the machine is suspended when idle and resumed with its memory as
 * it was: a connection the pool kept may have been closed by the database in the meantime,
 * without this process hearing of it. For a read, such a connection costs one transparent retry
 * on a fresh one, never an error on the page. A write is not sent again: it may have reached the
 * server before the connection died, so its error goes to the page and the human decides. Idle connections are closed after 10 s anyway (pg's own
 * default, written out because the reasoning depends on it), long before Fly suspends an idle
 * machine, so in practice the pool is empty when the machine resumes.
 */
class ConsolePool extends pg.Pool {
  constructor(connectionString: string) {
    super({ connectionString, max: 5, idleTimeoutMillis: 10_000 });
    // Without a listener, a connection the server ends while it is idle would end the process.
    this.on("error", (e) => console.error("database: idle connection lost:", e.message));
  }

  // oxlint-disable-next-line typescript/no-explicit-any -- pg's overloads, passed through as is
  override query(...args: any[]): any {
    const query = (super.query as (...a: unknown[]) => Promise<unknown>).bind(this);
    if (typeof args.at(-1) === "function") return query(...args);
    return query(...args).catch((e: unknown) => {
      if (!deadConnection(e) || !reads(args[0])) throw e;
      return query(...args);
    });
  }
}

let main: pg.Pool | undefined;
let itemPool: pg.Pool | undefined;
let itemDb: ReturnType<typeof connectItems> | undefined;

/** The main database, as `arb_console`. */
export function mainPool(): pg.Pool {
  main ??= new ConsolePool(required("MAIN_DATABASE_URL"));
  return main;
}

function connectItems() {
  itemPool = new ConsolePool(required("ITEM_STORE_URL"));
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
