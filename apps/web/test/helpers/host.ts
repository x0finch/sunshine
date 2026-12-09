// The outside world on the far side of the item store: a remote strategy's host taking up the
// requests the console wrote (as `item_engine`, the role the engine's host uses), and the
// signing machine writing its receipts. Signatures are not checked by the store, so none is
// made here; the console shows receipts and never verifies them.
import { createHash } from "node:crypto";
import pg from "pg";
import { as } from "./console.ts";

async function run(url: string, text: string, values: unknown[] = []) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query(text, values)).rows;
  } finally {
    await c.end();
  }
}

export class Host {
  private readonly engine: string;
  private readonly admin: string;
  private nonce = 0;
  private seq = 0;

  constructor(itemsAdmin: string) {
    this.admin = itemsAdmin;
    this.engine = as(itemsAdmin, "item_engine");
  }

  /** Requests no host has decided and no item answers for, oldest first. */
  async waiting(): Promise<{ strategy: string; request_id: string; body: any }[]> {
    return run(
      this.engine,
      "SELECT r.strategy, r.request_id, r.body FROM order_requests r WHERE r.outcome IS NULL " +
        "AND NOT EXISTS (SELECT 1 FROM items i WHERE i.strategy = r.strategy AND i.request_id = r.request_id) " +
        "ORDER BY r.pos",
    );
  }

  /** The host signs the request as an item; returns the item's id. */
  async place(
    strategy: string,
    requestId: string,
    action: unknown,
    over: Record<string, unknown> = {},
  ): Promise<string> {
    const body = { version: 2, strategy, request_id: requestId, action, ...over };
    const id = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    await run(
      this.engine,
      "INSERT INTO items (id, strategy, nonce, body, signature) VALUES ($1, $2, $3, $4, 'sig')",
      [id, strategy, ++this.nonce, JSON.stringify(body)],
    );
    return id;
  }

  async refuse(strategy: string, requestId: string, detail: string): Promise<void> {
    await run(
      this.engine,
      "UPDATE order_requests SET outcome = 'refused', detail = $3 WHERE strategy = $1 AND request_id = $2",
      [strategy, requestId, detail],
    );
  }

  /**
   * Makes a request look older than the time a host may take it up in, in place of waiting
   * that long. No role may change a request, so the store's triggers are set aside for this
   * one statement, which only the superuser can do.
   */
  async age(strategy: string, requestId: string): Promise<void> {
    const c = new pg.Client({ connectionString: this.admin });
    await c.connect();
    try {
      await c.query("SET session_replication_role = replica");
      await c.query(
        "UPDATE order_requests SET requested_at = now() - order_request_ttl() - interval '1 second' " +
          "WHERE strategy = $1 AND request_id = $2",
        [strategy, requestId],
      );
    } finally {
      await c.end();
    }
  }

  async receipt(item: string, status: string, over: Record<string, unknown> = {}): Promise<void> {
    await this.write({ item, status, ...over });
  }

  /**
   * A receipt the signer writes about a registration or a trade key request: its decision,
   * naming the strategy, and the registration or the request and slot.
   */
  async decision(
    status: "held" | "applied" | "undone" | "refused",
    about: { strategy: string } & (
      | { registration: string }
      | { key_request: string; slot: string }
    ),
    over: { detail?: string; hold_ends?: string } = {},
  ): Promise<void> {
    await this.write({ status, ...about, ...over });
  }

  private async write(fields: Record<string, unknown>): Promise<void> {
    const seq = ++this.seq;
    const body = { ts: `2026-12-09T00:0${seq}:00Z`, ...fields };
    await run(
      this.admin,
      "INSERT INTO receipts (seq, id, body, signature) VALUES ($1, $2, $3, 'sig')",
      [seq, createHash("sha256").update(`${seq}`).digest("hex"), JSON.stringify(body)],
    );
  }
}
