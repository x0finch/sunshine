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
  "vault_keys",
  "vault_used",
  "library_keys",
  "bindings",
  "applied_bindings",
  "tuned_limits",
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

  it("keeps one key in one slot while bound, and an ended binding's row", async () => {
    const bind = (slot: string, key: string, ended: string | null) =>
      asRole(
        own.url,
        "signer_state",
        "INSERT INTO bindings (strategy, slot, key_id, request, bound_at, ended_at, ended) " +
          "VALUES ('S', $1, $2, $3, now(), $4, $5)",
        [slot, key, "e".repeat(64), ended === null ? null : new Date(), ended],
      );
    await bind("a-trade", "1".repeat(64), null);
    await expect(bind("b-trade", "1".repeat(64), null)).rejects.toThrow(
      /bindings_one_slot_per_key/,
    );
    await bind("c-trade", "1".repeat(64), "unbound: the key was removed");
    await expect(
      asRole(own.url, "signer_state", "UPDATE bindings SET ended = NULL WHERE slot = 'c-trade'"),
    ).rejects.toThrow(/bindings_ended/);
    await asRole(own.url, "postgres", "DELETE FROM bindings");
  });

  it("lets the signer's role delete no binding and no library key: both keep their rows", async () => {
    for (const t of ["bindings", "library_keys", "applied_bindings"]) {
      await expect(asRole(own.url, "signer_state", `DELETE FROM ${t}`)).rejects.toThrow(
        /permission denied/,
      );
    }
  });

  it("lets the signer's role record an applied binding once, never change it", async () => {
    const insert = "INSERT INTO applied_bindings (request, applied_at) VALUES ($1, now())";
    await asRole(own.url, "signer_state", insert, ["a".repeat(64)]);
    await expect(asRole(own.url, "signer_state", insert, ["a".repeat(64)])).rejects.toThrow(
      /applied_bindings_pkey/,
    );
    await expect(
      asRole(own.url, "signer_state", "UPDATE applied_bindings SET applied_at = now()"),
    ).rejects.toThrow(/permission denied/);
  });

  it("keeps a tuned limit only as set by a lowering or by the passkey", async () => {
    const tune = (by: string) =>
      asRole(
        own.url,
        "signer_state",
        'INSERT INTO tuned_limits (strategy, "limit", manifest, value, set_by, request, set_at) ' +
          "VALUES ('S', 'max_size', $1, '5', $2, $3, now())",
        ["a".repeat(64), by, "b".repeat(64)],
      );
    await expect(tune("manifest")).rejects.toThrow(/tuned_limits_set_by/);
    await tune("console");
    await expect(tune("passkey")).rejects.toThrow(/tuned_limits_strategy_limit_pk/);
    await asRole(own.url, "signer_state", "DELETE FROM tuned_limits");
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
