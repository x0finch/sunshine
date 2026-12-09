// Migrates the signer's database once for the whole unit run and hands each test file the
// dump. Migrating PGlite costs a few seconds of CPU; paid in the first test of every file, under
// a full parallel run it pushed that test close to the 5-second test timeout.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { MIGRATIONS } from "../../src/state/db.ts";

/** Where the dump is, for test/helpers/state.ts; the workers start after this, with it set. */
export const TEMPLATE_ENV = "SIGNER_STATE_TEMPLATE";

export default async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "signer-state-"));
  const pg = new PGlite();
  await migrate(drizzle(pg), { migrationsFolder: MIGRATIONS });
  const dump = await pg.dumpDataDir("none");
  await pg.close();
  const path = join(dir, "template.tar");
  writeFileSync(path, Buffer.from(await dump.arrayBuffer()));
  process.env[TEMPLATE_ENV] = path;
  return () => rmSync(dir, { recursive: true, force: true });
}
