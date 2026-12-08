// The signer's own database for unit tests: PostgreSQL itself (PGlite, in process), migrated
// with the same files as production. Not a fake: the signer's storage is not the outside world.
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach } from "vite-plus/test";
import { MIGRATIONS, StateDb } from "../../src/state/db.ts";
import type { StateDatabase } from "../../src/state/db.ts";

let template: Promise<Blob> | null = null;
const open: PGlite[] = [];

afterEach(async () => {
  for (const pg of open.splice(0)) if (!pg.closed) await pg.close();
});

async function migrated(): Promise<Blob> {
  const pg = new PGlite();
  await migrate(drizzle(pg), { migrationsFolder: MIGRATIONS });
  const dump = await pg.dumpDataDir("none");
  await pg.close();
  return dump;
}

/** A fresh, migrated signer database, closed after the test. */
export async function freshStateDb(): Promise<StateDb> {
  template ??= migrated();
  const pg = new PGlite({ loadDataDir: await template });
  open.push(pg);
  return new StateDb(drizzle(pg) as unknown as StateDatabase);
}
