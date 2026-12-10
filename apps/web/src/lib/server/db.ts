// The console's two databases, each through its own role: the main database as `arb_console`
// (its own schema, and the engine's tables it is granted) and the item store as
// `item_console`. Neither role can write an item or a receipt, or change or remove a row the
// engine or the signing machine relies on; the grants are in each database's migrations.
import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as items from "@sunshine/signer/store/schema";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

type Which = "main" | "items";
type Pools = Partial<Record<Which, pg.Pool>>;
/** Where a request's pools connect: on Workers, each database's Hyperdrive binding. */
export type Urls = Record<Which, string>;
interface Scope {
  pools: Pools;
  urls?: Urls;
  /** Statements this request has sent; Hyperdrive counts each toward the daily quota. */
  queries: number;
}

const VARIABLE: Record<Which, string> = { main: "MAIN_DATABASE_URL", items: "ITEM_STORE_URL" };

// On Workers a connection can be used only by the request that opened it
// (https://developers.cloudflare.com/hyperdrive/observability/troubleshooting/), so the Worker
// entry runs each request in a scope of its own pools and closes them once the answer is sent.
// Outside a scope (Node, the tests) one pool per database serves every caller, as before.
const scope = new AsyncLocalStorage<Scope>();
const shared: Pools = {};
// At most 6 connections may be open at once per Worker request; two pools of 3 stay under it.
const PER_POOL = { scoped: 3, shared: 5 };

function open(which: Which): pg.Pool {
  const current = scope.getStore();
  if (current) {
    const url = current.urls?.[which] ?? required(VARIABLE[which]);
    return (current.pools[which] ??= counted(
      new pg.Pool({ connectionString: url, max: PER_POOL.scoped }),
      current,
    ));
  }
  const url = required(VARIABLE[which]);
  return (shared[which] ??= new pg.Pool({ connectionString: url, max: PER_POOL.shared }));
}

/** Counts every statement a client of `pool` sends; `pool.query` goes through one too. */
function counted(pool: pg.Pool, current: Scope): pg.Pool {
  pool.on("connect", (client) => {
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    client.query = ((...args: unknown[]) => {
      current.queries++;
      return query(...args);
    }) as typeof client.query;
  });
  return pool;
}

/** How many statements the current request has sent so far; 0 outside a request's scope. */
export function queriesSent(): number {
  return scope.getStore()?.queries ?? 0;
}

/**
 * A pool that hands each call to the pool of the request it runs in. It is a `pg.Pool` so
 * that Drizzle and Better Auth, which keep the pool they were given, treat it as one.
 */
class RoutedPool extends pg.Pool {
  readonly #which: Which;
  constructor(which: Which) {
    super({ max: 0 });
    this.#which = which;
  }
  override connect(...args: unknown[]): never {
    return (open(this.#which).connect as (...a: unknown[]) => never)(...args);
  }
  override query(...args: unknown[]): never {
    return (open(this.#which).query as (...a: unknown[]) => never)(...args);
  }
}

let main: RoutedPool | undefined;
let itemDb: ReturnType<typeof connectItems> | undefined;

/** The main database, as `arb_console`. */
export function mainPool(): pg.Pool {
  main ??= new RoutedPool("main");
  return main;
}

function connectItems() {
  return drizzle(new RoutedPool("items"), { schema: items });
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

/** Closes both shared pools, once every connection has closed; for tests and shutdown. */
export async function closeDatabases(): Promise<void> {
  await Promise.all(Object.values(shared).map(endPool));
  delete shared.main;
  delete shared.items;
}

/**
 * Runs `answer` with pools of its own, and closes them once the answer's body has been sent
 * or abandoned; `keep` holds the request open until then (a Worker's `ctx.waitUntil`). With
 * `urls` the pools connect there instead of to the URLs in the environment.
 */
export async function withRequestPools(
  answer: () => Promise<Response>,
  keep: (done: Promise<unknown>) => void,
  urls?: Urls,
): Promise<Response> {
  const pools: Pools = {};
  const close = () =>
    Promise.all(Object.values(pools).map(endPool)).catch((e) =>
      console.error("db: closing a request's pool failed:", e instanceof Error ? e.message : e),
    );
  let response: Response;
  try {
    response = await scope.run({ pools, urls, queries: 0 }, answer);
  } catch (e) {
    keep(close());
    throw e;
  }
  if (response.body === null) {
    keep(close());
    return response;
  }
  // A streamed page may still read the database while its body is being sent.
  const { readable, writable } = new TransformStream();
  keep(
    response.body
      .pipeTo(writable)
      .catch(() => {})
      .finally(close),
  );
  return new Response(readable, response);
}
