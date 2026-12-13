import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { freshSignerDb, freshStore } from "./helpers/db.ts";
import { asRole } from "./helpers/db.ts";

let own: { url: string; drop: () => Promise<void> };
let items: { url: string; drop: () => Promise<void> };
beforeAll(async () => {
  // The item store's migrations create its roles on the same server.
  items = await freshStore();
  own = await freshSignerDb();
  await asRole(
    own.url,
    "postgres",
    "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stranger') THEN CREATE ROLE stranger NOLOGIN; END IF; END $$",
  );
});
afterAll(async () => {
  await own.drop();
  await items.drop();
});

const TABLES = [
  "meta",
  "nonces",
  "request_ids",
  "registry",
  "items",
  "outbox",
  "vault_used",
  "library_keys",
];

describe("the signer's own database", () => {
  it("lets the signer's role read and write every table", async () => {
    await asRole(own.url, "signer_state", "INSERT INTO nonces VALUES ('S', 1)");
    await asRole(own.url, "signer_state", "UPDATE nonces SET next = 2");
    for (const t of TABLES) await asRole(own.url, "signer_state", `SELECT * FROM ${t}`);
    await asRole(own.url, "signer_state", "DELETE FROM nonces");
  });

  it.each(["item_engine", "item_signer", "item_supervisor", "item_console", "stranger"])(
    "refuses %s every table, to read or to write",
    async (role) => {
      for (const t of TABLES) {
        await expect(asRole(own.url, role, `SELECT * FROM public.${t}`)).rejects.toThrow(
          /permission denied/,
        );
        await expect(asRole(own.url, role, `DELETE FROM public.${t}`)).rejects.toThrow(
          /permission denied/,
        );
      }
      await expect(asRole(own.url, role, "CREATE TABLE public.mine (a int)")).rejects.toThrow(
        /permission denied/,
      );
    },
  );

  it("lets the signer's role delete no library key: a removed key keeps its row", async () => {
    await expect(asRole(own.url, "signer_state", "DELETE FROM library_keys")).rejects.toThrow(
      /permission denied/,
    );
  });

  it("lets no role but the signer's connect", async () => {
    const r = await asRole(
      own.url,
      "postgres",
      "SELECT r.rolname FROM pg_roles r WHERE has_database_privilege(r.rolname, current_database(), 'CONNECT') AND NOT r.rolsuper AND r.rolname IN ('signer_state', 'item_engine', 'item_signer', 'item_supervisor', 'item_console', 'stranger') ORDER BY 1",
    );
    expect(r.rows).toEqual([{ rolname: "signer_state" }]);
  });
});
