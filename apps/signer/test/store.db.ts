import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { asRole, freshStore } from "./helpers/db.ts";

let store: { url: string; drop: () => Promise<void> };
beforeAll(async () => {
  store = await freshStore();
});
afterAll(async () => {
  await store.drop();
});

const item = (id: string) => [id, "SmaStrike-001", 7, JSON.stringify({ a: 1 }), "sig"];
const insertItem =
  "INSERT INTO items (id, strategy, nonce, body, signature) VALUES ($1, $2, $3, $4, $5)";
const insertReceipt = "INSERT INTO receipts (seq, id, body, signature) VALUES ($1, $2, $3, $4)";

describe("item store accounts", () => {
  it("lets the engine add items and approvals and read receipts", async () => {
    await asRole(store.url, "item_engine", insertItem, item("a".repeat(64)));
    await asRole(
      store.url,
      "item_engine",
      "INSERT INTO approvals (item, credential_id, authenticator_data, client_data_json, signature) VALUES ($1,'c','a','d','s')",
      ["a".repeat(64)],
    );
    const r = await asRole(store.url, "item_engine", "SELECT count(*)::int AS n FROM receipts");
    expect(r.rows[0].n).toBe(0);
  });

  it("refuses the engine a receipt, a change or a removal", async () => {
    await expect(
      asRole(store.url, "item_engine", insertReceipt, [0, "b".repeat(64), "{}", "s"]),
    ).rejects.toThrow(/permission denied/);
    await expect(asRole(store.url, "item_engine", "UPDATE items SET nonce = 8")).rejects.toThrow(
      /permission denied/,
    );
    await expect(asRole(store.url, "item_engine", "DELETE FROM items")).rejects.toThrow(
      /permission denied/,
    );
  });

  it("lets the signer write receipts but not items or approvals", async () => {
    await asRole(store.url, "item_signer", insertReceipt, [0, "b".repeat(64), "{}", "s"]);
    await expect(
      asRole(store.url, "item_signer", insertItem, item("c".repeat(64))),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asRole(store.url, "item_signer", "UPDATE receipts SET signature = 'x'"),
    ).rejects.toThrow(/permission denied/);
  });

  it("refuses even the owner a rewrite of history", async () => {
    await expect(
      asRole(store.url, "postgres", "UPDATE receipts SET signature = 'x'"),
    ).rejects.toThrow(/append-only/);
    await expect(asRole(store.url, "postgres", "DELETE FROM items")).rejects.toThrow(/append-only/);
    await expect(asRole(store.url, "postgres", "TRUNCATE approvals")).rejects.toThrow(
      /append-only/,
    );
  });

  it("refuses an account that was never granted anything", async () => {
    await asRole(
      store.url,
      "postgres",
      "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stranger') THEN CREATE ROLE stranger NOLOGIN; END IF; END $$",
    );
    await expect(asRole(store.url, "stranger", "SELECT * FROM items")).rejects.toThrow(
      /permission denied/,
    );
  });
});

describe("an item's request id", () => {
  const v2 = (id: string, strategy: string, requestId: string) => [
    id,
    strategy,
    1,
    JSON.stringify({ version: 2, strategy, request_id: requestId }),
    "sig",
  ];
  const stored = (id: string) =>
    asRole(store.url, "item_signer", "SELECT request_id FROM items WHERE id = $1", [id]);

  it("refuses a second item of the same strategy with the same request id", async () => {
    await asRole(
      store.url,
      "item_engine",
      insertItem,
      v2("1".repeat(64), "Remote-001", "req-0001"),
    );
    await expect(
      asRole(store.url, "item_engine", insertItem, v2("2".repeat(64), "Remote-001", "req-0001")),
    ).rejects.toThrow(/items_strategy_request_id/);
    expect((await stored("2".repeat(64))).rows).toEqual([]);
    await asRole(
      store.url,
      "item_engine",
      insertItem,
      v2("3".repeat(64), "Remote-001", "req-0002"),
    );
  });

  it("accepts the same request id under another strategy", async () => {
    await asRole(
      store.url,
      "item_engine",
      insertItem,
      v2("4".repeat(64), "Remote-002", "req-0001"),
    );
    expect((await stored("4".repeat(64))).rows).toEqual([{ request_id: "req-0001" }]);
  });

  it("takes the request id from the body, never from the writer", async () => {
    await expect(
      asRole(
        store.url,
        "item_engine",
        "INSERT INTO items (id, strategy, nonce, body, signature, request_id) " +
          "VALUES ($1, $2, $3, $4, $5, 'req-9999')",
        v2("5".repeat(64), "Remote-001", "req-0003"),
      ),
    ).rejects.toThrow(/cannot insert a non-DEFAULT value into column "request_id"/);
  });

  it("leaves version 1 items, which have none, alone", async () => {
    const v1 = (id: string) => [id, "SmaStrike-001", 8, JSON.stringify({ version: 1 }), "sig"];
    await asRole(store.url, "item_engine", insertItem, v1("6".repeat(64)));
    await asRole(store.url, "item_engine", insertItem, v1("7".repeat(64)));
    expect((await stored("7".repeat(64))).rows).toEqual([{ request_id: null }]);
  });
});

describe("key requests", () => {
  const insertKey =
    "INSERT INTO key_requests (id, recipient, role, body, envelope, credential_id, " +
    "authenticator_data, client_data_json, signature) VALUES ($1,$2,$3,'{}','{}','c','a','d','s')";

  it("lets the engine only insert, and each recipient see and remove only its own", async () => {
    await asRole(store.url, "item_engine", insertKey, ["e".repeat(64), "signer", "trade"]);
    await asRole(store.url, "item_engine", insertKey, ["e".repeat(64), "supervisor", "read"]);
    await expect(asRole(store.url, "item_engine", "SELECT * FROM key_requests")).rejects.toThrow(
      /permission denied/,
    );
    const signer = await asRole(store.url, "item_signer", "SELECT role FROM key_requests");
    expect(signer.rows).toEqual([{ role: "trade" }]);
    const supervisor = await asRole(store.url, "item_supervisor", "SELECT role FROM key_requests");
    expect(supervisor.rows).toEqual([{ role: "read" }]);
    await asRole(store.url, "item_signer", "DELETE FROM key_requests");
    const left = await asRole(store.url, "postgres", "SELECT role FROM key_requests");
    expect(left.rows).toEqual([{ role: "read" }]);
  });

  it("refuses a key routed to the wrong recipient", async () => {
    await expect(
      asRole(store.url, "item_engine", insertKey, ["f".repeat(64), "supervisor", "trade"]),
    ).rejects.toThrow(/key_requests_route/);
  });

  it("routes a version 2 slot to either recipient, and nowhere else", async () => {
    const insertV2 =
      "INSERT INTO key_requests (id, recipient, role, body, envelope, credential_id, " +
      "authenticator_data, client_data_json, signature) " +
      "VALUES ($1,$2,$3,'{\"version\":2}','{}','c','a','d','s')";
    await asRole(store.url, "item_engine", insertV2, ["1".repeat(64), "signer", "main-trade"]);
    await asRole(store.url, "item_engine", insertV2, ["1".repeat(64), "supervisor", "main-read"]);
    const supervisor = await asRole(
      store.url,
      "item_supervisor",
      "SELECT role FROM key_requests WHERE id = $1",
      ["1".repeat(64)],
    );
    expect(supervisor.rows).toEqual([{ role: "main-read" }]);
    await expect(
      asRole(store.url, "item_engine", insertV2, ["2".repeat(64), "engine", "main-read"]),
    ).rejects.toThrow(/key_requests_route/);
    await expect(
      asRole(store.url, "item_engine", insertV2, ["2".repeat(64), "signer", "Main Trade"]),
    ).rejects.toThrow(/key_requests_route/);
  });
});

describe("registrations", () => {
  const insert =
    "INSERT INTO registrations (id, strategy, body, credential_id, authenticator_data, " +
    "client_data_json, signature) VALUES ($1,'S','{}','c','a','d','s')";

  it("lets the engine append, the signer and supervisor read, and nobody change one", async () => {
    await asRole(store.url, "item_engine", insert, ["a".repeat(64)]);
    for (const role of ["item_signer", "item_supervisor"]) {
      const r = await asRole(store.url, role, "SELECT strategy FROM registrations");
      expect(r.rows).toEqual([{ strategy: "S" }]);
      await expect(asRole(store.url, role, insert, ["b".repeat(64)])).rejects.toThrow(
        /permission denied/,
      );
    }
    await expect(
      asRole(store.url, "postgres", "UPDATE registrations SET strategy = 'T'"),
    ).rejects.toThrow(/append-only/);
  });
});
