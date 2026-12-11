import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { PgItemStore } from "../src/store/pg.ts";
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
const insertApproval =
  "INSERT INTO approvals (item, credential_id, authenticator_data, client_data_json, signature) VALUES ($1,'c','a','d','s')";

describe("item store accounts", () => {
  it("lets the engine add items and read receipts, and the console add approvals", async () => {
    await asRole(store.url, "item_engine", insertItem, item("a".repeat(64)));
    await asRole(store.url, "item_console", insertApproval, ["a".repeat(64)]);
    const r = await asRole(store.url, "item_engine", "SELECT count(*)::int AS n FROM receipts");
    expect(r.rows[0].n).toBe(0);
  });

  it("no longer lets the engine write what the console writes", async () => {
    await expect(
      asRole(store.url, "item_engine", insertApproval, ["a".repeat(64)]),
    ).rejects.toThrow(/permission denied/);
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

  it("lets the supervisor read the signer's receipts and write none", async () => {
    const r = await asRole(store.url, "item_supervisor", "SELECT count(*)::int AS n FROM receipts");
    expect(r.rows[0].n).toBeGreaterThanOrEqual(0);
    await expect(
      asRole(store.url, "item_supervisor", insertReceipt, [90, "d".repeat(64), "{}", "s"]),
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

  it("lets the console only insert, and each recipient see and remove only its own", async () => {
    await asRole(store.url, "item_console", insertKey, ["e".repeat(64), "signer", "trade"]);
    await asRole(store.url, "item_console", insertKey, ["e".repeat(64), "supervisor", "read"]);
    for (const role of ["item_console", "item_engine"]) {
      await expect(asRole(store.url, role, "SELECT * FROM key_requests")).rejects.toThrow(
        /permission denied/,
      );
    }
    await expect(
      asRole(store.url, "item_engine", insertKey, ["e".repeat(64), "signer", "trade"]),
    ).rejects.toThrow(/permission denied/);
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
      asRole(store.url, "item_console", insertKey, ["f".repeat(64), "supervisor", "trade"]),
    ).rejects.toThrow(/key_requests_route/);
  });

  it("routes a version 2 slot to either recipient, and nowhere else", async () => {
    const insertV2 =
      "INSERT INTO key_requests (id, recipient, role, body, envelope, credential_id, " +
      "authenticator_data, client_data_json, signature) " +
      "VALUES ($1,$2,$3,'{\"version\":2}','{}','c','a','d','s')";
    await asRole(store.url, "item_console", insertV2, ["1".repeat(64), "signer", "main-trade"]);
    await asRole(store.url, "item_console", insertV2, ["1".repeat(64), "supervisor", "main-read"]);
    const supervisor = await asRole(
      store.url,
      "item_supervisor",
      "SELECT role FROM key_requests WHERE id = $1",
      ["1".repeat(64)],
    );
    expect(supervisor.rows).toEqual([{ role: "main-read" }]);
    await expect(
      asRole(store.url, "item_console", insertV2, ["2".repeat(64), "engine", "main-read"]),
    ).rejects.toThrow(/key_requests_route/);
    await expect(
      asRole(store.url, "item_console", insertV2, ["2".repeat(64), "signer", "Main Trade"]),
    ).rejects.toThrow(/key_requests_route/);
  });
});

describe("registrations", () => {
  const insert =
    "INSERT INTO registrations (id, strategy, body, credential_id, authenticator_data, " +
    "client_data_json, signature) VALUES ($1,'S','{}','c','a','d','s')";

  it("lets the console append, the signer and supervisor read, and nobody change one", async () => {
    await asRole(store.url, "item_console", insert, ["a".repeat(64)]);
    for (const role of ["item_signer", "item_supervisor", "item_engine"]) {
      const r = await asRole(store.url, role, "SELECT strategy FROM registrations");
      expect(r.rows).toEqual([{ strategy: "S" }]);
      await expect(asRole(store.url, role, insert, ["b".repeat(64)])).rejects.toThrow(
        /permission denied/,
      );
    }
    await expect(
      asRole(store.url, "postgres", "UPDATE registrations SET strategy = 'T'"),
    ).rejects.toThrow(/append-only/);
    await expect(
      asRole(store.url, "item_console", "UPDATE registrations SET strategy = 'T'"),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("order requests", () => {
  const ask =
    "INSERT INTO order_requests (strategy, request_id, agent, body) VALUES ($1, $2, 'agt_1', '{}')";
  const v2 = (id: string, strategy: string, requestId: string) => [
    id,
    strategy,
    1,
    JSON.stringify({ version: 2, strategy, request_id: requestId }),
    "sig",
  ];
  const outcome = (strategy: string, requestId: string) =>
    asRole(
      store.url,
      "item_console",
      "SELECT outcome, detail, decided_at IS NOT NULL AS decided FROM order_requests WHERE strategy = $1 AND request_id = $2",
      [strategy, requestId],
    );

  it("lets the console ask once per strategy and request id, dated by the database", async () => {
    await asRole(store.url, "item_console", ask, ["Remote-101", "ask-0001"]);
    await expect(
      asRole(store.url, "item_console", ask, ["Remote-101", "ask-0001"]),
    ).rejects.toThrow(/order_requests_strategy_request_id/);
    await expect(
      asRole(
        store.url,
        "item_console",
        "INSERT INTO order_requests (strategy, request_id, agent, body, requested_at) VALUES ('Remote-101', 'ask-0002', 'agt_1', '{}', now() + interval '1 hour')",
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asRole(
        store.url,
        "item_console",
        "INSERT INTO order_requests (strategy, request_id, agent, body, outcome) VALUES ('Remote-101', 'ask-0003', 'agt_1', '{}', 'refused')",
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it("gives the console no way to write an item or a receipt, or change or remove a row", async () => {
    await expect(
      asRole(store.url, "item_console", insertItem, v2("8".repeat(64), "Remote-101", "ask-0001")),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asRole(store.url, "item_console", insertReceipt, [9, "9".repeat(64), "{}", "s"]),
    ).rejects.toThrow(/permission denied/);
    for (const table of ["items", "approvals", "receipts", "registrations", "order_requests"]) {
      await expect(asRole(store.url, "item_console", `DELETE FROM ${table}`)).rejects.toThrow(
        /permission denied/,
      );
    }
    await expect(
      asRole(store.url, "item_console", "UPDATE order_requests SET outcome = 'refused'"),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asRole(store.url, "item_console", "UPDATE approvals SET signature = 'x'"),
    ).rejects.toThrow(/permission denied/);
  });

  it("lets the host refuse a request once, and then no item is taken for it", async () => {
    await asRole(store.url, "item_console", ask, ["Remote-102", "ask-0001"]);
    await asRole(
      store.url,
      "item_engine",
      "UPDATE order_requests SET outcome = 'refused', detail = 'over the cap' WHERE strategy = 'Remote-102' AND request_id = 'ask-0001'",
    );
    expect((await outcome("Remote-102", "ask-0001")).rows).toEqual([
      { outcome: "refused", detail: "over the cap", decided: true },
    ]);
    await expect(
      asRole(store.url, "item_engine", insertItem, v2("a1".repeat(32), "Remote-102", "ask-0001")),
    ).rejects.toThrow(/was refused/);
    await expect(
      asRole(
        store.url,
        "item_engine",
        "UPDATE order_requests SET outcome = 'expired' WHERE strategy = 'Remote-102'",
      ),
    ).rejects.toThrow(/decided already/);
    await expect(
      asRole(store.url, "item_engine", "UPDATE order_requests SET body = '{}'"),
    ).rejects.toThrow(/permission denied/);
  });

  it("never takes an item for a request older than the time it may wait", async () => {
    await asRole(
      store.url,
      "postgres",
      "INSERT INTO order_requests (strategy, request_id, agent, body, requested_at) VALUES ('Remote-103', 'ask-0001', 'agt_1', '{}', now() - order_request_ttl())",
    );
    await expect(
      asRole(store.url, "item_engine", insertItem, v2("a2".repeat(32), "Remote-103", "ask-0001")),
    ).rejects.toThrow(/expired before it was taken up/);
    await asRole(
      store.url,
      "item_engine",
      "UPDATE order_requests SET outcome = 'expired' WHERE strategy = 'Remote-103'",
    );
    expect((await outcome("Remote-103", "ask-0001")).rows[0].outcome).toBe("expired");
  });

  it("takes a request's item in time, and then it can no longer be refused or expire", async () => {
    await asRole(store.url, "item_console", ask, ["Remote-104", "ask-0001"]);
    await expect(
      asRole(
        store.url,
        "item_engine",
        "UPDATE order_requests SET outcome = 'expired' WHERE strategy = 'Remote-104'",
      ),
    ).rejects.toThrow(/has not expired/);
    await asRole(
      store.url,
      "item_engine",
      insertItem,
      v2("a3".repeat(32), "Remote-104", "ask-0001"),
    );
    await expect(
      asRole(
        store.url,
        "item_engine",
        "UPDATE order_requests SET outcome = 'refused' WHERE strategy = 'Remote-104'",
      ),
    ).rejects.toThrow(/became an item/);
  });

  /** One account's open transaction: statements run in it until it commits. */
  async function opened(role: string) {
    const pg = (await import("pg")).default;
    const c = new pg.Client({ connectionString: store.url });
    await c.connect();
    await c.query(`SET ROLE ${role}`);
    await c.query("BEGIN");
    return c;
  }
  const settled = (p: Promise<unknown>) =>
    p.then(
      () => "done",
      (e: Error) => e.message,
    );
  const items_of = async (strategy: string) =>
    (await asRole(store.url, "postgres", "SELECT id FROM items WHERE strategy = $1", [strategy]))
      .rows.length;

  it("never lets an item and its request's expiry, started together, both succeed", async () => {
    // A request one second from expiring. The item's transaction starts while it is in time;
    // the host's expiry starts after.
    await asRole(
      store.url,
      "postgres",
      "INSERT INTO order_requests (strategy, request_id, agent, body, requested_at) VALUES ('Remote-205', 'ask-0001', 'agt_1', '{}', now() - order_request_ttl() + interval '1 second'), ('Remote-206', 'ask-0001', 'agt_1', '{}', now() - order_request_ttl() + interval '1 second')",
    );
    const early = [await opened("item_engine"), await opened("item_engine")];
    for (const c of early) await c.query("SELECT now()");
    await new Promise((r) => setTimeout(r, 1500));

    // The expiry first: the item waits for it, then sees the request expired.
    const expiry = await opened("item_engine");
    await expiry.query(
      "UPDATE order_requests SET outcome = 'expired' WHERE strategy = 'Remote-205'",
    );
    const item = settled(
      early[0]!.query(insertItem, v2("a5".repeat(32), "Remote-205", "ask-0001")),
    );
    await new Promise((r) => setTimeout(r, 300));
    await expiry.query("COMMIT");
    expect(await item).toMatch(/was expired/);
    await early[0]!.query("ROLLBACK");
    expect((await outcome("Remote-205", "ask-0001")).rows[0].outcome).toBe("expired");
    expect(await items_of("Remote-205")).toBe(0);

    // The item first: the expiry waits for it, then finds the item.
    await early[1]!.query(insertItem, v2("a6".repeat(32), "Remote-206", "ask-0001"));
    const late = await opened("item_engine");
    const expired = settled(
      late.query("UPDATE order_requests SET outcome = 'expired' WHERE strategy = 'Remote-206'"),
    );
    await new Promise((r) => setTimeout(r, 300));
    await early[1]!.query("COMMIT");
    expect(await expired).toMatch(/became an item/);
    await late.query("ROLLBACK");
    expect((await outcome("Remote-206", "ask-0001")).rows[0].outcome).toBeNull();
    expect(await items_of("Remote-206")).toBe(1);
    for (const c of [...early, expiry, late]) await c.end();
  });

  it("wakes whoever listens when the console asks", async () => {
    const pg = (await import("pg")).default;
    const listener = new pg.Client({ connectionString: store.url });
    await listener.connect();
    await listener.query("SET ROLE item_engine");
    const heard = new Promise<string | undefined>((done) =>
      listener.on("notification", (n) => done(n.payload)),
    );
    await listener.query("LISTEN order_requests");
    await asRole(store.url, "item_console", ask, ["Remote-105", "ask-0001"]);
    expect(await heard).toBe("Remote-105");
    await listener.end();
  });
});

describe("resumes and the signer's status", () => {
  const insert =
    "INSERT INTO resumes (id, target, body, credential_id, authenticator_data, " +
    "client_data_json, signature) VALUES ($1, $2, $3, 'c', 'a', 'd', 's')";

  it("lets the console append, each target read only its own, and nobody change one", async () => {
    await asRole(store.url, "item_console", insert, [
      "e".repeat(64),
      "engine",
      { target: "engine" },
    ]);
    await asRole(store.url, "item_console", insert, [
      "f".repeat(64),
      "signer",
      { target: "signer" },
    ]);
    await expect(
      asRole(store.url, "item_console", insert, ["9".repeat(64), "signer", { target: "engine" }]),
    ).rejects.toThrow(/resumes_target/);
    const engine = await asRole(store.url, "item_supervisor", "SELECT target FROM resumes");
    expect(engine.rows).toEqual([{ target: "engine" }]);
    const signer = await asRole(store.url, "item_signer", "SELECT target FROM resumes");
    expect(signer.rows).toEqual([{ target: "signer" }]);
    await expect(asRole(store.url, "item_engine", "SELECT * FROM resumes")).rejects.toThrow(
      /permission denied/,
    );
    await expect(asRole(store.url, "postgres", "DELETE FROM resumes")).rejects.toThrow(
      /append-only/,
    );
  });

  it("is written by the signer and read by the console", async () => {
    await asRole(
      store.url,
      "item_signer",
      "INSERT INTO signer_status (state, reason) VALUES ('tighten_only', 'x') ON CONFLICT (one) DO UPDATE SET state = EXCLUDED.state",
    );
    const r = await asRole(store.url, "item_console", "SELECT state FROM signer_status");
    expect(r.rows).toEqual([{ state: "tighten_only" }]);
    await expect(
      asRole(store.url, "item_console", "UPDATE signer_status SET state = 'normal'"),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("close requests (#72)", () => {
  const insert =
    "INSERT INTO close_requests (id, strategy, body, credential_id, authenticator_data, " +
    "client_data_json, signature) VALUES ($1, $2, $3, 'c', 'a', 'd', 's')";
  const body = { type: "close_request", strategy: "SmaStrike-001" };

  it("lets the console append, the signer and the supervisor read, and nobody change one", async () => {
    await asRole(store.url, "item_console", insert, ["c".repeat(64), "SmaStrike-001", body]);
    await expect(
      asRole(store.url, "item_console", insert, ["d".repeat(64), "Other-001", body]),
    ).rejects.toThrow(/close_requests_strategy/);
    for (const role of ["item_signer", "item_supervisor"]) {
      const r = await asRole(store.url, role, "SELECT strategy FROM close_requests");
      expect(r.rows).toEqual([{ strategy: "SmaStrike-001" }]);
    }
    await expect(
      asRole(store.url, "item_signer", insert, ["e".repeat(64), "SmaStrike-001", body]),
    ).rejects.toThrow(/permission denied/);
    await expect(asRole(store.url, "item_engine", "SELECT * FROM close_requests")).rejects.toThrow(
      /permission denied/,
    );
    await expect(asRole(store.url, "postgres", "DELETE FROM close_requests")).rejects.toThrow(
      /append-only/,
    );
  });

  it("are read by the signer after a position, with the passkey's assertion", async () => {
    const pool = new pg.Pool({ connectionString: store.url, max: 1 });
    try {
      const reader = new PgItemStore(pool);
      const rows = await reader.closeRequestsAfter(0);
      expect(rows.map((r) => [r.id, r.assertion.credentialId])).toEqual([["c".repeat(64), "c"]]);
      expect(await reader.closeRequestsAfter(rows[0]!.pos)).toEqual([]);
    } finally {
      await pool.end();
    }
  });
});

describe("pause requests (#72)", () => {
  const insert =
    "INSERT INTO pause_requests (id, strategy, body, credential_id, authenticator_data, " +
    "client_data_json, signature) VALUES ($1, $2, $3, 'c', 'a', 'd', 's')";
  const body = { type: "pause_request", strategy: "SmaStrike-001" };

  it("lets the console append, the supervisor read, and nobody change one", async () => {
    await asRole(store.url, "item_console", insert, ["c".repeat(64), "SmaStrike-001", body]);
    await expect(
      asRole(store.url, "item_console", insert, ["d".repeat(64), "Other-001", body]),
    ).rejects.toThrow(/pause_requests_strategy/);
    await expect(
      asRole(store.url, "item_console", insert, [
        "e".repeat(64),
        "SmaStrike-001",
        { ...body, type: "close_request" },
      ]),
    ).rejects.toThrow(/pause_requests_strategy/);
    const r = await asRole(store.url, "item_supervisor", "SELECT strategy FROM pause_requests");
    expect(r.rows).toEqual([{ strategy: "SmaStrike-001" }]);
    for (const role of ["item_signer", "item_engine"]) {
      await expect(asRole(store.url, role, "SELECT * FROM pause_requests")).rejects.toThrow(
        /permission denied/,
      );
    }
    await expect(
      asRole(store.url, "item_supervisor", insert, ["f".repeat(64), "SmaStrike-001", body]),
    ).rejects.toThrow(/permission denied/);
    await expect(asRole(store.url, "postgres", "DELETE FROM pause_requests")).rejects.toThrow(
      /append-only/,
    );
  });
});

describe("request undos (#72)", () => {
  const insert = "INSERT INTO request_undos (request, undone_by) VALUES ($1, $2)";

  it("lets the console and the signer record one per request, and the supervisor read them", async () => {
    await asRole(store.url, "item_console", insert, ["a".repeat(64), "console:alice"]);
    await expect(
      asRole(store.url, "item_signer", insert, ["a".repeat(64), "telegram"]),
    ).rejects.toThrow(/request_undos_request_unique/);
    await asRole(store.url, "item_signer", insert, ["b".repeat(64), "telegram"]);
    await expect(asRole(store.url, "item_console", insert, ["not hex", "x"])).rejects.toThrow(
      /request_undos_shape/,
    );
    await expect(asRole(store.url, "item_console", insert, ["c".repeat(64), ""])).rejects.toThrow(
      /request_undos_shape/,
    );
    const r = await asRole(
      store.url,
      "item_supervisor",
      "SELECT request, undone_by FROM request_undos ORDER BY pos",
    );
    expect(r.rows).toEqual([
      { request: "a".repeat(64), undone_by: "console:alice" },
      { request: "b".repeat(64), undone_by: "telegram" },
    ]);
    await expect(
      asRole(store.url, "item_supervisor", insert, ["d".repeat(64), "x"]),
    ).rejects.toThrow(/permission denied/);
    await expect(asRole(store.url, "item_engine", "SELECT * FROM request_undos")).rejects.toThrow(
      /permission denied/,
    );
    await expect(asRole(store.url, "postgres", "DELETE FROM request_undos")).rejects.toThrow(
      /append-only/,
    );
  });

  it("are read and recorded by the signer", async () => {
    const pool = new pg.Pool({ connectionString: store.url, max: 1 });
    try {
      const signer = new PgItemStore(pool);
      expect(await signer.undone([])).toEqual(new Set());
      await signer.recordUndo("e".repeat(64), "telegram");
      await signer.recordUndo("a".repeat(64), "telegram");
      expect(await signer.undone(["a".repeat(64), "e".repeat(64), "f".repeat(64)])).toEqual(
        new Set(["a".repeat(64), "e".repeat(64)]),
      );
      const kept = await pool.query("SELECT undone_by FROM request_undos WHERE request = $1", [
        "a".repeat(64),
      ]);
      expect(kept.rows).toEqual([{ undone_by: "console:alice" }]);
    } finally {
      await pool.end();
    }
  });
});

describe("request outcomes (#72)", () => {
  const insert =
    "INSERT INTO request_outcomes (request, strategy, writer, outcome, reason) VALUES ($1, $2, $3, $4, $5)";

  it("are appended by the signer and the supervisor, each for itself, and read by the console", async () => {
    await asRole(store.url, "item_signer", insert, [
      "a".repeat(64),
      "Sma-001",
      "signer",
      "applied",
      null,
    ]);
    await asRole(store.url, "item_supervisor", insert, [
      "a".repeat(64),
      "Sma-001",
      "supervisor",
      "refused",
      "not running",
    ]);
    await expect(
      asRole(store.url, "item_signer", insert, [
        "a".repeat(64),
        "Sma-001",
        "signer",
        "undone",
        null,
      ]),
    ).rejects.toThrow(/request_outcomes_request_writer/);
    await expect(
      asRole(store.url, "item_signer", insert, [
        "b".repeat(64),
        "Sma-001",
        "supervisor",
        "applied",
        null,
      ]),
    ).rejects.toThrow(/may not write outcomes of supervisor/);
    await expect(
      asRole(store.url, "item_supervisor", insert, [
        "b".repeat(64),
        "Sma-001",
        "signer",
        "applied",
        null,
      ]),
    ).rejects.toThrow(/may not write outcomes of signer/);
    await expect(
      asRole(store.url, "item_signer", insert, ["b".repeat(64), "Sma-001", "signer", "done", null]),
    ).rejects.toThrow(/request_outcomes_shape/);
    for (const role of ["item_console", "item_engine"]) {
      await expect(
        asRole(store.url, role, insert, ["c".repeat(64), "Sma-001", "signer", "applied", null]),
      ).rejects.toThrow(/permission denied/);
    }
    const r = await asRole(
      store.url,
      "item_console",
      "SELECT writer, outcome, reason FROM request_outcomes ORDER BY pos",
    );
    expect(r.rows).toEqual([
      { writer: "signer", outcome: "applied", reason: null },
      { writer: "supervisor", outcome: "refused", reason: "not running" },
    ]);
    await expect(
      asRole(store.url, "item_engine", "SELECT * FROM request_outcomes"),
    ).rejects.toThrow(/permission denied/);
    await expect(asRole(store.url, "postgres", "DELETE FROM request_outcomes")).rejects.toThrow(
      /append-only/,
    );
  });

  it("are recorded by the signer, the first record kept", async () => {
    const pool = new pg.Pool({ connectionString: store.url, max: 1 });
    try {
      const signer = new PgItemStore(pool);
      const o = { request: "d".repeat(64), strategy: "Sma-001", reason: null };
      await signer.recordOutcome({ ...o, outcome: "undone" });
      await signer.recordOutcome({ ...o, outcome: "applied" });
      const kept = await pool.query(
        "SELECT writer, outcome FROM request_outcomes WHERE request = $1",
        ["d".repeat(64)],
      );
      expect(kept.rows).toEqual([{ writer: "signer", outcome: "undone" }]);
    } finally {
      await pool.end();
    }
  });
});

describe("limit changes and the limits in force (#72)", () => {
  const insert =
    "INSERT INTO limit_changes (id, strategy, body, credential_id, authenticator_data, " +
    "client_data_json, signature) VALUES ($1, $2, $3, $4, $5, $6, $7)";
  const body = (over: Record<string, unknown> = {}) => ({
    type: "limit_change",
    strategy: "SmaStrike-001",
    limit: "max_size",
    value: "5",
    ...over,
  });
  const unsigned = [null, null, null, null];

  it("lets the console append, signed or not, only the signer read, and nobody change one", async () => {
    await asRole(store.url, "item_console", insert, [
      "1".repeat(64),
      "SmaStrike-001",
      body(),
      ...unsigned,
    ]);
    await asRole(store.url, "item_console", insert, [
      "2".repeat(64),
      "SmaStrike-001",
      body({ value: "8" }),
      "c",
      "a",
      "d",
      "s",
    ]);
    await expect(
      asRole(store.url, "item_console", insert, [
        "3".repeat(64),
        "SmaStrike-001",
        body(),
        "c",
        null,
        null,
        null,
      ]),
    ).rejects.toThrow(/limit_changes_shape/);
    await expect(
      asRole(store.url, "item_console", insert, ["3".repeat(64), "Other-001", body(), ...unsigned]),
    ).rejects.toThrow(/limit_changes_shape/);
    for (const [over, what] of [
      [{ value: "-1" }, "a negative value"],
      [{ value: "1e3" }, "an exponent"],
      [{ value: "1".repeat(41) }, "a value too long"],
      [{ limit: "instruments" }, "the instruments"],
    ] as const) {
      await expect(
        asRole(store.url, "item_console", insert, [
          "4".repeat(64),
          "SmaStrike-001",
          body(over),
          ...unsigned,
        ]),
        what,
      ).rejects.toThrow(/limit_changes_value/);
    }
    const read = await asRole(
      store.url,
      "item_signer",
      "SELECT body->>'value' AS value FROM limit_changes ORDER BY pos",
    );
    expect(read.rows).toEqual([{ value: "5" }, { value: "8" }]);
    for (const role of ["item_supervisor", "item_engine"]) {
      await expect(asRole(store.url, role, "SELECT * FROM limit_changes")).rejects.toThrow(
        /permission denied/,
      );
    }
    await expect(
      asRole(store.url, "item_signer", insert, [
        "5".repeat(64),
        "SmaStrike-001",
        body(),
        ...unsigned,
      ]),
    ).rejects.toThrow(/permission denied/);
    await expect(asRole(store.url, "postgres", "DELETE FROM limit_changes")).rejects.toThrow(
      /append-only/,
    );
  });

  it("are read by the signer after a position, a lowering without an assertion", async () => {
    const pool = new pg.Pool({ connectionString: store.url, max: 1 });
    try {
      const reader = new PgItemStore(pool);
      const rows = await reader.limitChangesAfter(0);
      expect(rows.map((r) => [r.id, r.assertion?.credentialId ?? null])).toEqual([
        ["1".repeat(64), null],
        ["2".repeat(64), "c"],
      ]);
      expect(await reader.limitChangesAfter(rows[1]!.pos)).toEqual([]);
    } finally {
      await pool.end();
    }
  });

  it("in force are reported by the signer only, replacing its row, and read by the console", async () => {
    const pool = new pg.Pool({ connectionString: store.url, max: 1 });
    try {
      const signer = new PgItemStore(pool);
      const row = {
        strategy: "SmaStrike-001",
        limit: "max_size" as const,
        manifest: "a".repeat(64),
        value: "10",
        setBy: "manifest" as const,
        request: null,
        setAt: null,
      };
      await signer.publishLimits([row]);
      const at = new Date("2026-12-11T12:00:00Z");
      await signer.publishLimits([
        { ...row, value: "5", setBy: "console", request: "1".repeat(64), setAt: at },
      ]);
      const r = await asRole(
        store.url,
        "item_console",
        "SELECT value, set_by, request, set_at FROM limits_in_force",
      );
      expect(r.rows).toEqual([
        { value: "5", set_by: "console", request: "1".repeat(64), set_at: at },
      ]);
    } finally {
      await pool.end();
    }
    const write =
      'INSERT INTO limits_in_force (strategy, "limit", manifest, value, set_by, request, set_at) ' +
      "VALUES ('S', $1, $2, '1', $3, $4, $5)";
    await expect(
      asRole(store.url, "item_signer", write, [
        "max_size",
        "a".repeat(64),
        "manifest",
        "1".repeat(64),
        null,
      ]),
    ).rejects.toThrow(/limits_in_force_shape/);
    await expect(
      asRole(store.url, "item_signer", write, [
        "instruments",
        "a".repeat(64),
        "manifest",
        null,
        null,
      ]),
    ).rejects.toThrow(/limits_in_force_shape/);
    await expect(
      asRole(store.url, "item_signer", write, [
        "max_size",
        "a".repeat(64),
        "console",
        "1".repeat(64),
        null,
      ]),
    ).rejects.toThrow(/limits_in_force_shape/);
    for (const role of ["item_console", "item_engine", "item_supervisor"]) {
      await expect(
        asRole(store.url, role, write, ["max_size", "a".repeat(64), "manifest", null, null]),
      ).rejects.toThrow(/permission denied/);
    }
    await expect(asRole(store.url, "item_signer", "DELETE FROM limits_in_force")).rejects.toThrow(
      /permission denied/,
    );
  });
});

describe("the key library", () => {
  const insert =
    "INSERT INTO key_requests (id, recipient, role, body, envelope, credential_id, " +
    "authenticator_data, client_data_json, signature) VALUES ($1,$2,$3,$4,$5,'c','a','d','s')";
  const add = { type: "library_key", action: "add", recipient: "signer" };
  const remove = { type: "library_key", action: "remove", recipient: "signer" };
  const envelope = { recipient: "signer", epk: "e", iv: "i", ct: "c" };
  const status =
    "INSERT INTO library_status (key_id, holder, venue, state, reason, checked_at, request, " +
    "uid, is_main, perm, ip, okx_label, acct_type) VALUES ($1, 'signer', 'okx', $2, $3, now(), " +
    "$4, $5, $6, $7, $8, $9, $10)";
  const stored = (keyId: string) => [
    keyId,
    "stored",
    null,
    "a".repeat(64),
    "448811",
    false,
    ["read_only", "trade"],
    ["203.0.113.7"],
    "sun-trade",
    "1",
  ];

  it("lets the console insert an add with its envelope and a remove without one, to the signer", async () => {
    await asRole(store.url, "item_console", insert, [
      "7".repeat(64),
      "signer",
      "library",
      add,
      envelope,
    ]);
    await asRole(store.url, "item_console", insert, [
      "8".repeat(64),
      "signer",
      "library",
      remove,
      null,
    ]);
    const signer = await asRole(
      store.url,
      "item_signer",
      "SELECT id FROM key_requests WHERE role = 'library' ORDER BY id",
    );
    expect(signer.rows).toEqual([{ id: "7".repeat(64) }, { id: "8".repeat(64) }]);
  });

  it("routes a library request addressed to the supervisor to the supervisor alone", async () => {
    await asRole(store.url, "item_console", insert, [
      "6".repeat(64),
      "supervisor",
      "library",
      { ...add, recipient: "supervisor" },
      { ...envelope, recipient: "supervisor" },
    ]);
    const seen = async (role: string) =>
      (await asRole(store.url, role, "SELECT id FROM key_requests WHERE id = $1", ["6".repeat(64)]))
        .rows;
    expect(await seen("item_supervisor")).toEqual([{ id: "6".repeat(64) }]);
    expect(await seen("item_signer")).toEqual([]);
    await asRole(store.url, "item_supervisor", "DELETE FROM key_requests WHERE id = $1", [
      "6".repeat(64),
    ]);
  });

  it.each([
    ["an add without its envelope", "signer", "library", add, null],
    ["a remove with an envelope", "signer", "library", remove, envelope],
    [
      "a row whose recipient is not the body's",
      "signer",
      "library",
      { ...add, recipient: "supervisor" },
      envelope,
    ],
    ["a library request under a slot's role", "signer", "main-trade", add, envelope],
    ["a version 2 key request without an envelope", "signer", "main-trade", { version: 2 }, null],
    ["a version 1 key request without an envelope", "signer", "trade", {}, null],
  ])("refuses %s", async (_, recipient, role, body, env) => {
    await expect(
      asRole(store.url, "item_console", insert, ["9".repeat(64), recipient, role, body, env]),
    ).rejects.toThrow(/key_requests_route/);
  });

  const binding = {
    type: "key_binding",
    keys: { "main-trade": "a".repeat(64), "main-read": "b".repeat(64) },
  };

  it("routes a binding's rows, one per slot it names, each to its holder, without an envelope", async () => {
    const id = "5".repeat(64);
    await asRole(store.url, "item_console", insert, [id, "signer", "main-trade", binding, null]);
    await asRole(store.url, "item_console", insert, [id, "supervisor", "main-read", binding, null]);
    const roles = async (role: string) =>
      (await asRole(store.url, role, "SELECT role FROM key_requests WHERE id = $1", [id])).rows;
    expect(await roles("item_signer")).toEqual([{ role: "main-trade" }]);
    expect(await roles("item_supervisor")).toEqual([{ role: "main-read" }]);
    await asRole(store.url, "item_signer", "DELETE FROM key_requests WHERE id = $1", [id]);
    await asRole(store.url, "item_supervisor", "DELETE FROM key_requests WHERE id = $1", [id]);
  });

  it.each([
    ["a binding with an envelope", "signer", "main-trade", binding, envelope],
    ["a binding row for a slot it does not name", "signer", "other-trade", binding, null],
    ["a binding row under the library's role", "signer", "library", binding, null],
    ["a binding to no holder", "engine", "main-trade", binding, null],
    [
      "a binding whose keys are not an object",
      "signer",
      "main-trade",
      { ...binding, keys: ["main-trade"] },
      null,
    ],
  ])("refuses %s", async (_, recipient, role, body, env) => {
    await expect(
      asRole(store.url, "item_console", insert, ["4".repeat(64), recipient, role, body, env]),
    ).rejects.toThrow(/key_requests_route/);
  });

  it("never lets the console read a key request, its envelope least of all", async () => {
    for (const columns of ["envelope", "id, body", "*"]) {
      await expect(
        asRole(store.url, "item_console", `SELECT ${columns} FROM key_requests`),
      ).rejects.toThrow(/permission denied/);
    }
  });

  it("is reported by the signer, read by the console, and written by nobody else", async () => {
    await asRole(store.url, "item_signer", status, stored("1".repeat(64)));
    await asRole(
      store.url,
      "item_signer",
      "UPDATE library_status SET state = 'removed' WHERE key_id = $1",
      ["1".repeat(64)],
    );
    const shown = await asRole(
      store.url,
      "item_console",
      "SELECT key_id, state FROM library_status",
    );
    expect(shown.rows).toEqual([{ key_id: "1".repeat(64), state: "removed" }]);
    await expect(asRole(store.url, "item_console", status, stored("2".repeat(64)))).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      asRole(store.url, "item_console", "UPDATE library_status SET state = 'stored'"),
    ).rejects.toThrow(/permission denied/);
    await expect(asRole(store.url, "item_console", "DELETE FROM library_status")).rejects.toThrow(
      /permission denied/,
    );
    for (const role of ["item_engine", "item_supervisor"]) {
      await expect(asRole(store.url, role, "SELECT * FROM library_status")).rejects.toThrow(
        /permission denied/,
      );
    }
  });

  it("refuses a status no holder may report", async () => {
    const mainStored = stored("3".repeat(64));
    mainStored[5] = true;
    await expect(asRole(store.url, "item_signer", status, mainStored)).rejects.toThrow(
      /library_status_stored/,
    );
    const refusedWithoutReason = stored("4".repeat(64));
    refusedWithoutReason[1] = "refused";
    await expect(asRole(store.url, "item_signer", status, refusedWithoutReason)).rejects.toThrow(
      /library_status_reason/,
    );
    const halfReported = stored("5".repeat(64));
    halfReported[9] = null;
    await expect(asRole(store.url, "item_signer", status, halfReported)).rejects.toThrow(
      /library_status_reported/,
    );
  });
});
