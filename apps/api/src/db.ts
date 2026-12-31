// The one way to the database: Drizzle over D1. What its builder cannot say (a change that goes by
// whether the one before it changed anything, lists that SQLite takes apart itself, an index named
// for the planner) is written with `sql`, over the same tables.
import { sql, type SQL } from "drizzle-orm";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import type { Env } from "./env.ts";

export type Db = DrizzleD1Database;
/** One of several statements that are stored together or not at all. */
export type Statement = BatchItem<"sqlite">;

const made = new WeakMap<D1Database, Db>();
export function dbOf(env: Pick<Env, "DB">): Db {
  const db = made.get(env.DB) ?? drizzle(env.DB);
  made.set(env.DB, db);
  return db;
}

/** The first row of what a statement written with `sql` finds, null when it finds none. */
export async function first<T extends object>(db: Db, query: SQL): Promise<T | null> {
  // The names of what it selects are the query's own: who writes it says what it finds.
  const found = (await db.get(query)) as T | null | undefined;
  return found ?? null;
}

/** In a statement that is stored with one before it: only if that one changed something. */
export const CHANGED = sql`changes() > 0`;
