// The signer's own database for unit tests: PostgreSQL itself (PGlite, in process), migrated
// with the same files as production. Not a fake: the signer's storage is not the outside world.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach } from "vite-plus/test";
import { StateDb } from "../../src/state/db.ts";
import type { StateDatabase } from "../../src/state/db.ts";
import { TEMPLATE_ENV } from "../setup/state-template.ts";

// Migrated once for the run (test/setup/state-template.ts).
let template: Blob | null = null;
const open: PGlite[] = [];

afterEach(async () => {
  for (const pg of open.splice(0)) if (!pg.closed) await pg.close();
});

/** A fresh, migrated signer database, closed after the test. */
export async function freshStateDb(): Promise<StateDb> {
  const path = process.env[TEMPLATE_ENV];
  if (path === undefined) throw new Error(`${TEMPLATE_ENV} is not set: run with the unit project`);
  template ??= new Blob([readFileSync(path)]);
  const pg = new PGlite({ loadDataDir: template });
  open.push(pg);
  return new StateDb(drizzle(pg) as unknown as StateDatabase);
}
