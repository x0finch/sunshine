// A console for one test file: a fresh main database with the engine's tables and the
// console's `web` schema, a fresh item store, each reached through the console's own role,
// and the MCP endpoint served over HTTP the way srvx serves it in production.
import { readdirSync, readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { serve } from "srvx";

let made = 0;

const ENGINE_MIGRATIONS = new URL("../../../engine/src/arb/store/migrations/", import.meta.url);
const WEB_MIGRATIONS = new URL("../../drizzle", import.meta.url).pathname;
const ITEM_MIGRATIONS = new URL("../../../signer/drizzle", import.meta.url).pathname;
/** The role that owns the console's schema; it is no engine role and no console login. */
export const SCHEMA_OWNER = "arb_console_owner";

function admin(): string {
  const url = process.env.WEB_TEST_URL;
  if (!url) throw new Error("WEB_TEST_URL is not set");
  return url;
}

async function sql(url: string, text: string): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(text);
  } finally {
    await c.end();
  }
}

/** The same server and credentials, another database, acting as `role`. */
export function as(url: string, role?: string, database?: string): string {
  const u = new URL(url);
  if (database) u.pathname = `/${database}`;
  if (role) u.searchParams.set("options", `-c role=${role}`);
  return u.toString();
}

async function database(prefix: string): Promise<{ name: string; url: string }> {
  const name = `${prefix}_${process.pid}_${Date.now()}_${made++}`;
  await sql(admin(), `CREATE DATABASE ${name}`);
  return { name, url: as(admin(), undefined, name) };
}

/** The engine's SQL files in name order, each in its own transaction, as `arb.cli migrate`. */
export async function migrateEngine(url: string): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations " +
        "(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    for (const file of readdirSync(ENGINE_MIGRATIONS)
      .filter((f) => f.endsWith(".sql"))
      .sort()) {
      await c.query("BEGIN");
      await c.query(readFileSync(new URL(file, ENGINE_MIGRATIONS), "utf8"));
      await c.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
      await c.query("COMMIT");
    }
  } finally {
    await c.end();
  }
}

/** The console's migrations, as the schema's owner. */
export async function migrateWeb(url: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: as(url, SCHEMA_OWNER), max: 1 });
  try {
    await migrate(drizzle(pool), {
      migrationsFolder: WEB_MIGRATIONS,
      migrationsSchema: "web_migrations",
    });
  } finally {
    await pool.end();
  }
}

export interface Databases {
  /** Superuser connections, for setting up and inspecting rows. */
  mainAdmin: string;
  itemsAdmin: string;
  /** What the console is given: `arb_console` and `item_console`. */
  main: string;
  items: string;
  drop: () => Promise<void>;
}

/** A fresh main database (engine, then console migrations) and a fresh item store. */
export async function freshDatabases(): Promise<Databases> {
  const main = await database("main_test");
  const items = await database("items_test");
  await sql(
    main.url,
    `DO $$ BEGIN CREATE ROLE ${SCHEMA_OWNER} NOLOGIN;
     EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
     GRANT CREATE ON DATABASE ${main.name} TO ${SCHEMA_OWNER}`,
  );
  await migrateEngine(main.url);
  await migrateWeb(main.url);
  const pool = new pg.Pool({ connectionString: items.url, max: 1 });
  await migrate(drizzle(pool), { migrationsFolder: ITEM_MIGRATIONS });
  await pool.end();
  return {
    mainAdmin: main.url,
    itemsAdmin: items.url,
    main: as(main.url, "arb_console"),
    items: as(items.url, "item_console"),
    drop: async () => {
      for (const name of [main.name, items.name]) {
        await sql(admin(), `DROP DATABASE ${name} WITH (FORCE)`);
      }
    },
  };
}

/** Points the console's settings at the databases, as a deployment would. */
export function useDatabases(d: Databases): void {
  process.env.MAIN_DATABASE_URL = d.main;
  process.env.ITEM_STORE_URL = d.items;
}

/** Serves a fetch handler on a free local port. */
export async function listen(
  handler: (request: Request) => Promise<Response>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = serve({ fetch: handler, port: 0, hostname: "127.0.0.1", silent: true });
  await server.ready();
  return { url: (server.url ?? "").replace(/\/$/, ""), close: () => server.close(true) };
}

async function admin_(url: string, text: string, values: unknown[] = []) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query(text, values)).rows;
  } finally {
    await c.end();
  }
}

/**
 * An agent strategy as the supervisor and a human's approval leave it in the main database:
 * with `manifest`, that version is stored and approved, and the strategy is enabled unless
 * told otherwise; with `uid`, the subaccount its enable's two keys belong to.
 */
export async function agentStrategy(
  mainAdmin: string,
  s: {
    id: string;
    agent: string;
    manifest?: { hash: string; body: unknown };
    enabled?: boolean;
    uid?: string;
  },
): Promise<void> {
  await admin_(
    mainAdmin,
    "INSERT INTO strategies (id, strategy_path, config_path, config, kind, agent, subaccount_uid) " +
      "VALUES ($1, 'agent', 'agent', '{}', 'agent', $2, $3)",
    [s.id, s.agent, s.uid ?? null],
  );
  if (s.manifest === undefined) return;
  await admin_(
    mainAdmin,
    "INSERT INTO manifests (hash, strategy, body, submitted_by) VALUES ($1, $2, $3, $4)",
    [s.manifest.hash, s.id, JSON.stringify(s.manifest.body), s.agent],
  );
  await admin_(mainAdmin, "UPDATE strategies SET approved_hash = $2, enabled = $3 WHERE id = $1", [
    s.id,
    s.manifest.hash,
    s.enabled ?? true,
  ]);
}

/** Runs one statement as the superuser of a test database. */
export const asAdmin = admin_;
