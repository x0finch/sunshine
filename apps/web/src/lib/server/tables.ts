// Every row the console reads or writes, in one place. The main database holds the strategy
// list, what agents submitted and the release's risk files; the item store holds items, the
// signing machine's receipts and what the console appends there (approvals, registrations,
// key requests, order requests). Nothing here decides anything: `service.ts` does.
import { and, asc, desc, eq, inArray, isNull, notExists, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type pg from "pg";
import {
  approvals,
  closeRequests,
  items,
  keyRequests,
  limitChanges,
  limitsInForce,
  orderRequests,
  pauseRequests,
  receipts,
  registrations,
  requestOutcomes,
  requestUndos,
  resumes,
  signerPasskey,
  signerStatus,
} from "@sunshine/signer/store/schema";
import { reportedEnv, type Env } from "../env.ts";
import type { Json } from "../json.ts";
import type { Holder, LibraryKey } from "../library.ts";
import type { HeldRequest, Outcome } from "../requests.ts";
import type { LimitChange, LimitRow, Tunable } from "../limits.ts";
import type { AccountRow } from "../run-board.ts";
import type { KeyReceipt } from "../strategy-state.ts";
import type { ItemStore } from "./db.ts";

export interface StrategyRow {
  id: string;
  subaccount: string;
  kind: string;
  agent: string | null;
  config: Json;
  itemPublicKey: string | null;
  enabled: boolean;
  approvedHash: string | null;
  /** The registration the supervisor applied for `approvedHash` (contracts/strategy_states). */
  approvedRegistration: string | null;
  /** The environment its last enable chose, as the engine records it; null before it did. */
  env: Env | null;
}

export interface StoredManifest {
  hash: string;
  strategy: string;
  body: Json;
  submittedBy: string;
  submittedAt: string;
}

export interface EnableRequestRow {
  pos: number;
  strategy: string;
  manifest: string;
  requestedBy: string;
  requestedAt: string;
}

export interface PendingItem {
  id: string;
  body: { [key: string]: Json };
  submittedAt: string;
}

export interface Assertion {
  credentialId: string;
  authenticatorData: string;
  clientDataJson: string;
  signature: string;
}

export interface WrittenItem {
  id: string;
  requestId: string | null;
  body: { [key: string]: Json };
  submittedAt: string;
}

export interface OrderRequestRow {
  strategy: string;
  requestId: string;
  agent: string;
  body: Json;
  requestedAt: string;
  outcome: "refused" | "expired" | null;
  detail: string | null;
  decidedAt: string | null;
  /** Waited longer than the item store lets a request wait: it is never placed now. */
  late: boolean;
}

/**
 * One order as an exchange's order history shows it: what it trades, and the latest receipt the
 * signer wrote about it. A reprice or a cancel shows the order it acts on.
 */
export interface RecentOrder {
  item: string;
  strategy: string;
  kind: string;
  instrument: string | null;
  side: string | null;
  size: string | null;
  price: string | null;
  status: string;
  ts: string;
  detail: string | null;
  /** The latest fill the signer reported for this item, if any. */
  fill: { size: string; avg_price: string } | null;
}

/** A strategy's equity at one instant, as its host's risk monitor sampled it. */
export interface EquityPoint {
  strategy: string;
  ts: string;
  equity: string;
}

/** One change of a trading state, as `trading_state_history` recorded it. */
export interface StateChange {
  ts: string;
  state: string;
  reason: string;
  /** A change of the row '*', which holds every strategy. */
  all: boolean;
  /**
   * A human's request the supervisor carried out (request_outcomes): a pause or resume of new
   * positions, or a close. Null for a change of the trading state.
   */
  act: "pause" | "resume" | "close" | null;
}

/** An order the human approved that the signer still holds before placing it (#72). */
export interface HeldItem extends PendingItem {
  /** When the signer wrote its `accepted` receipt, by the signer's clock. */
  approvedAt: string;
  /** Whether a human undid the approval (request_undos). */
  undone: boolean;
}

export interface ReceiptRow {
  item: string;
  status: string;
  ts: string;
  detail: string | null;
  fill: { size: string; avg_price: string } | null;
}

/** A strategy's latest registration as stored; the console checks nothing in it. */
export interface RegistrationRow {
  body: Json;
  submittedAt: string;
  /** The latest receipt the signer wrote about it; null until it decided anything. */
  decision: { status: string; detail?: string; hold_ends?: string } | null;
}

/** A strategy the engine has tightened (`*` is every strategy), as the main database has it. */
export interface TradingStateRow {
  strategy: string;
  state: "HALTED" | "REDUCING";
  reason: string;
}

/** What a verifier said about its approval passkey at start; null when it has not said. */
export type PasskeyReport = { credentialId: string | null } | null;

export interface SignerStatusRow {
  state: string;
  reason: string;
}

export type ContentKind = "code_bundle" | "settings";

/** What a human may reject: an order waiting for approval, or a strategy version. */
export type RejectionKind = "item" | "manifest";

/** A human's rejection of an item or a manifest version, as the console's schema has it. */
export interface Rejection {
  target: string;
  reason: string | null;
  at: string;
}

export interface ConsoleTables {
  strategies(): Promise<StrategyRow[]>;
  createAgentStrategy(id: string, subaccount: string, agent: string): Promise<void>;
  insertManifest(hash: string, strategy: string, body: Json, agent: string): Promise<void>;
  manifest(hash: string): Promise<StoredManifest | null>;
  manifestsOf(strategy: string): Promise<StoredManifest[]>;
  /** Each strategy with the `subaccount_uid` of each of its stored manifests, once per pair. */
  subaccountUids(): Promise<{ strategy: string; uid: string }[]>;
  insertContent(kind: ContentKind, hash: string, body: Json, agent: string): Promise<void>;
  content(kind: ContentKind, hash: string): Promise<Json | null>;
  submitted(kind: ContentKind, hash: string, agent: string): Promise<boolean>;
  insertEnableRequest(strategy: string, manifest: string, agent: string): Promise<void>;
  enableRequests(): Promise<EnableRequestRow[]>;
  /** Read slot kinds (`okx_read:<slot>`) to the key's fingerprint; never the sealed key. */
  readKeys(strategy: string): Promise<Record<string, string>>;
  readKeyRefusals(strategy: string): Promise<Record<string, string>>;
  storedBy(agent: string): Promise<number>;
  riskFile(name: string): Promise<{ name: string; hash: string; text: string } | null>;

  pending(): Promise<PendingItem[]>;
  /**
   * Orders approved in the last 15 minutes whose only receipt is the signer's `accepted`, written
   * at approval: what it still holds before placing them, oldest first. A close let through under
   * a close request (an `accepted` with a detail) and a cancel go out at once and are left out.
   */
  heldItems(): Promise<HeldItem[]>;
  /** One item as the item store has it, whatever became of it since. */
  item(id: string): Promise<PendingItem | null>;
  /** Whether an approval names the item: the signer acts on it whatever the console says. */
  approved(item: string): Promise<boolean>;
  insertApproval(item: string, a: Assertion): Promise<void>;
  /** The human's rejections of these items or versions. */
  rejections(kind: RejectionKind, targets: string[]): Promise<Rejection[]>;
  /** Writes the rejection unless one is there already; whether this call wrote it. */
  insertRejection(
    kind: RejectionKind,
    target: string,
    reason: string | null,
    user: string,
  ): Promise<boolean>;
  insertKeyRequest(
    id: string,
    slot: string,
    recipient: string,
    body: Json,
    envelope: Json,
    a: Assertion,
  ): Promise<void>;
  insertRegistration(id: string, strategy: string, body: Json, a: Assertion): Promise<void>;
  /** The engine's trading states other than ACTIVE. */
  tightened(): Promise<TradingStateRow[]>;
  /** What the signer last published about itself; null before it ever has. */
  signerStatus(): Promise<SignerStatusRow | null>;
  /** The approval passkey the supervisor and the signer each say they were deployed with. */
  approvalPasskeys(): Promise<{ engine: PasskeyReport; signer: PasskeyReport }>;
  insertResume(id: string, target: string, body: Json, a: Assertion): Promise<void>;
  /** Whether the strategy's new positions are paused (the supervisor writes the row, #72). */
  paused(strategy: string): Promise<boolean>;
  insertCloseRequest(id: string, strategy: string, body: Json, a: Assertion): Promise<void>;
  insertPauseRequest(id: string, strategy: string, body: Json, a: Assertion): Promise<void>;
  /** An undo of a request in its hold; a request undone already keeps its first undo. */
  insertUndo(request: string, by: string): Promise<void>;
  /**
   * The strategy's latest close, pause and resume requests, newest first, at most `limit`, each
   * with what the signer and the supervisor said became of it (request_outcomes).
   */
  latestRequests(strategy: string, limit: number): Promise<HeldRequest[]>;
  /** A change to a tunable limit (#72); `a` is null for an unsigned lowering. */
  insertLimitChange(id: string, strategy: string, body: Json, a: Assertion | null): Promise<void>;
  /** The values in force the signer reports for the strategy, with the manifest each is for. */
  limitsInForce(strategy: string): Promise<(Omit<LimitRow, "cap"> & { manifest: string })[]>;
  /** The strategy's latest limit changes, newest first, with what the signer said of each. */
  latestLimitChanges(strategy: string, limit: number): Promise<LimitChange[]>;
  /** The strategy's latest registration, with the signer's latest receipt about it. */
  latestRegistration(strategy: string): Promise<RegistrationRow | null>;
  /** The signer's latest receipt naming a registration; null before it decided anything. */
  decisionOn(registration: string): Promise<RegistrationRow["decision"]>;
  /** The signer's key receipts naming the strategy (key requests and bindings), oldest first. */
  keyReceipts(strategy: string): Promise<KeyReceipt[]>;
  /** Each read slot ever bound to a library key: whether its binding is in force with a stored key. */
  readBindings(strategy: string): Promise<Record<string, boolean>>;
  /**
   * Every library key either holder reported on (the signer's trade keys in the item store, the
   * supervisor's read keys in the main database), and each key added here that neither has yet,
   * with the name the human gave it.
   */
  libraryKeys(): Promise<LibraryKey[]>;
  /** Each sub-account uid a stored manifest names, with the sub-account name it gives. */
  accountNames(): Promise<Record<string, string>>;
  /** Names a key the human added; a later add of the same key renames it. */
  nameLibraryKey(
    keyId: string,
    name: string,
    recipient: Holder,
    request: string,
    user: string,
  ): Promise<void>;
  /** Writes the request unless one is there under the same strategy and request id. */
  insertOrderRequest(strategy: string, requestId: string, agent: string, body: Json): Promise<void>;
  orderRequest(strategy: string, requestId: string): Promise<OrderRequestRow | null>;
  orderRequestsOf(strategy: string, limit: number): Promise<OrderRequestRow[]>;
  /** An agent's requests no host has decided yet, and that may still be placed. */
  waitingOf(agent: string): Promise<number>;
  itemByRequest(strategy: string, requestId: string): Promise<WrittenItem | null>;
  itemsOf(strategy: string, limit: number): Promise<WrittenItem[]>;
  receiptsOf(itemIds: string[]): Promise<ReceiptRow[]>;

  /** Each strategy's account as its host last published it. */
  accounts(): Promise<AccountRow[]>;
  /**
   * The opens the signer accepted on a UTC day (`YYYY-MM-DD`), by strategy: an `accepted`
   * receipt, on its own day, of an item whose order is an open or a reprice of one. The
   * signer's own count for the orders-per-day cap (`Signer.count`).
   */
  opensAcceptedOn(day: string): Promise<Record<string, number>>;
  /** The latest orders, one row each with its latest receipt, of one strategy or of all. */
  recentOrders(limit: number, strategy?: string): Promise<RecentOrder[]>;
  /**
   * Equity since an instant, the last sample in each `stepSecs` bucket, oldest first; of one
   * strategy or of all.
   */
  equitySince(since: string, stepSecs: number, strategy?: string): Promise<EquityPoint[]>;
  /** Each strategy's first equity sample at or after an instant. */
  equityAt(since: string): Promise<Record<string, string>>;
  /** Each change of the strategy's trading state and of the row '*', newest first. */
  stateChanges(strategy: string, limit: number): Promise<StateChange[]>;
  /** The strategy's pauses, resumes and closes the supervisor carried out, newest first. */
  requestChanges(strategy: string, limit: number): Promise<StateChange[]>;
}

const iso = (t: Date | string | null): string =>
  t === null ? "" : (t instanceof Date ? t : new Date(t)).toISOString();

const CONTENT_TABLE: Record<ContentKind, string> = {
  code_bundle: "code_bundles",
  settings: "strategy_settings",
};

const late = sql<boolean>`${orderRequests.requestedAt} <= now() - order_request_ttl()`;

export class PgConsoleTables implements ConsoleTables {
  private readonly main: pg.Pool;
  private readonly store: ItemStore;

  constructor(main: pg.Pool, store: ItemStore) {
    this.main = main;
    this.store = store;
  }

  private async rows<T>(text: string, values: unknown[] = []): Promise<T[]> {
    return (await this.main.query(text, values)).rows as T[];
  }

  async strategies(): Promise<StrategyRow[]> {
    const rows = await this.rows<{
      id: string;
      subaccount: string;
      kind: string;
      agent: string | null;
      config: Json;
      item_public_key: string | null;
      enabled: boolean;
      approved_hash: string | null;
      approved_registration: string | null;
      env: string | null;
    }>(
      // `env` is read from the row as JSON, so a database the engine has not given the column
      // yet reads as null rather than failing.
      "SELECT id, subaccount, kind, agent, config, item_public_key, enabled, approved_hash, " +
        "approved_registration, to_jsonb(s) ->> 'env' AS env FROM strategies s ORDER BY id",
    );
    return rows.map((r) => ({
      id: r.id,
      subaccount: r.subaccount,
      kind: r.kind,
      agent: r.agent,
      config: r.config,
      itemPublicKey: r.item_public_key,
      enabled: r.enabled,
      approvedHash: r.approved_hash,
      approvedRegistration: r.approved_registration,
      env: reportedEnv(r.env),
    }));
  }

  async createAgentStrategy(id: string, subaccount: string, agent: string): Promise<void> {
    await this.main.query(
      "INSERT INTO strategies (id, subaccount, strategy_path, config_path, config, kind, agent) " +
        "VALUES ($1, $2, 'agent', 'agent', '{}', 'agent', $3) ON CONFLICT (id) DO NOTHING",
      [id, subaccount, agent],
    );
  }

  async insertManifest(hash: string, strategy: string, body: Json, agent: string): Promise<void> {
    await this.main.query(
      "INSERT INTO manifests (hash, strategy, body, submitted_by) VALUES ($1, $2, $3, $4) " +
        "ON CONFLICT (hash) DO NOTHING",
      [hash, strategy, JSON.stringify(body), agent],
    );
  }

  private static stored(r: {
    hash: string;
    strategy: string;
    body: Json;
    submitted_by: string;
    submitted_at: Date;
  }): StoredManifest {
    return {
      hash: r.hash,
      strategy: r.strategy,
      body: r.body,
      submittedBy: r.submitted_by,
      submittedAt: iso(r.submitted_at),
    };
  }

  async manifest(hash: string): Promise<StoredManifest | null> {
    const [r] = await this.rows<Parameters<typeof PgConsoleTables.stored>[0]>(
      "SELECT hash, strategy, body, submitted_by, submitted_at FROM manifests WHERE hash = $1",
      [hash],
    );
    return r === undefined ? null : PgConsoleTables.stored(r);
  }

  async manifestsOf(strategy: string): Promise<StoredManifest[]> {
    const rows = await this.rows<Parameters<typeof PgConsoleTables.stored>[0]>(
      "SELECT hash, strategy, body, submitted_by, submitted_at FROM manifests " +
        "WHERE strategy = $1 ORDER BY submitted_at, hash",
      [strategy],
    );
    return rows.map((r) => PgConsoleTables.stored(r));
  }

  async subaccountUids(): Promise<{ strategy: string; uid: string }[]> {
    return this.rows<{ strategy: string; uid: string }>(
      "SELECT DISTINCT strategy, body->>'subaccount_uid' AS uid FROM manifests " +
        "WHERE body ? 'subaccount_uid'",
    );
  }

  async insertContent(kind: ContentKind, hash: string, body: Json, agent: string): Promise<void> {
    const client = await this.main.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO ${CONTENT_TABLE[kind]} (hash, body) VALUES ($1, $2) ON CONFLICT (hash) DO NOTHING`,
        [hash, JSON.stringify(body)],
      );
      await client.query(
        "INSERT INTO submissions (kind, hash, agent) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [kind, hash, agent],
      );
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async content(kind: ContentKind, hash: string): Promise<Json | null> {
    const [r] = await this.rows<{ body: Json }>(
      `SELECT body FROM ${CONTENT_TABLE[kind]} WHERE hash = $1`,
      [hash],
    );
    return r === undefined ? null : r.body;
  }

  async submitted(kind: ContentKind, hash: string, agent: string): Promise<boolean> {
    const rows = await this.rows(
      "SELECT 1 FROM submissions WHERE kind = $1 AND hash = $2 AND agent = $3",
      [kind, hash, agent],
    );
    return rows.length > 0;
  }

  async insertEnableRequest(strategy: string, manifest: string, agent: string): Promise<void> {
    await this.main.query(
      "INSERT INTO enable_requests (strategy, manifest, requested_by) VALUES ($1, $2, $3)",
      [strategy, manifest, agent],
    );
  }

  async enableRequests(): Promise<EnableRequestRow[]> {
    const rows = await this.rows<{
      pos: string;
      strategy: string;
      manifest: string;
      requested_by: string;
      requested_at: Date;
    }>(
      "SELECT pos, strategy, manifest, requested_by, requested_at FROM enable_requests " +
        "ORDER BY pos DESC LIMIT 200",
    );
    return rows.map((r) => ({
      pos: Number(r.pos),
      strategy: r.strategy,
      manifest: r.manifest,
      requestedBy: r.requested_by,
      requestedAt: iso(r.requested_at),
    }));
  }

  async readKeys(strategy: string): Promise<Record<string, string>> {
    const rows = await this.rows<{ kind: string; public_info: string }>(
      "SELECT kind, public_info FROM strategy_secrets WHERE strategy = $1 AND kind LIKE 'okx_read%'",
      [strategy],
    );
    return Object.fromEntries(rows.map((r) => [r.kind, r.public_info]));
  }

  /** The latest refusal of each read slot, unless a key was stored there since. */
  async readKeyRefusals(strategy: string): Promise<Record<string, string>> {
    const rows = await this.rows<{ slot: string; reason: string }>(
      `SELECT DISTINCT ON (r.slot) r.slot, r.reason FROM read_key_refusals r
         LEFT JOIN strategy_secrets k
           ON k.strategy = r.strategy AND k.kind = 'okx_read:' || r.slot
        WHERE r.strategy = $1 AND (k.updated_at IS NULL OR r.at > k.updated_at)
        ORDER BY r.slot, r.at DESC`,
      [strategy],
    );
    return Object.fromEntries(rows.map((r) => [r.slot, r.reason]));
  }

  async latestRegistration(strategy: string): Promise<RegistrationRow | null> {
    const [r] = await this.store
      .select({
        id: registrations.id,
        body: registrations.body,
        submittedAt: registrations.submittedAt,
      })
      .from(registrations)
      .where(eq(registrations.strategy, strategy))
      .orderBy(desc(registrations.pos))
      .limit(1);
    if (r === undefined) return null;
    return {
      body: r.body as Json,
      submittedAt: iso(r.submittedAt),
      decision: await this.decisionOn(r.id),
    };
  }

  async decisionOn(registration: string): Promise<RegistrationRow["decision"]> {
    const [d] = await this.store
      .select({ body: receipts.body })
      .from(receipts)
      .where(eq(sql`${receipts.body} ->> 'registration'`, registration))
      .orderBy(desc(receipts.seq))
      .limit(1);
    const b = d?.body as { status: string; detail?: string; hold_ends?: string } | undefined;
    return b === undefined
      ? null
      : {
          status: b.status,
          ...(b.detail === undefined ? {} : { detail: b.detail }),
          ...(b.hold_ends === undefined ? {} : { hold_ends: b.hold_ends }),
        };
  }

  async keyReceipts(strategy: string): Promise<KeyReceipt[]> {
    const rows = await this.store
      .select({ body: receipts.body })
      .from(receipts)
      .where(
        and(
          eq(sql`${receipts.body} ->> 'strategy'`, strategy),
          sql`${receipts.body} ? 'key_request'`,
        ),
      )
      .orderBy(asc(receipts.seq));
    return rows.map((r) => {
      const b = r.body as { slot: string; status: KeyReceipt["status"]; detail?: string };
      return {
        slot: b.slot,
        status: b.status,
        ...(b.detail === undefined ? {} : { detail: b.detail }),
      };
    });
  }

  async readBindings(strategy: string): Promise<Record<string, boolean>> {
    const rows = await this.rows<{ slot: string; in_use: boolean }>(
      `SELECT b.slot, (b.ended_at IS NULL AND s.state = 'stored') AS in_use
         FROM key_bindings b JOIN library_status s ON s.key_id = b.key_id
        WHERE b.strategy = $1`,
      [strategy],
    );
    return Object.fromEntries(rows.map((r) => [r.slot, r.in_use]));
  }

  async libraryKeys(): Promise<LibraryKey[]> {
    type Row = {
      key_id: string;
      state: LibraryKey["state"];
      reason: string | null;
      uid: string | null;
      okx_label: string | null;
      env: string | null;
      ip: string[] | null;
      bound_strategy: string | null;
      bound_slot: string | null;
    };
    // `env` as JSON, as in strategies(): a holder that does not report it yet reads as null.
    const columns =
      "key_id, state, reason, uid, okx_label, to_jsonb(l) ->> 'env' AS env, ip, " +
      "bound_strategy, bound_slot FROM library_status l";
    const [read, trade, names] = await Promise.all([
      this.rows<Row>(`SELECT ${columns}`),
      this.store.execute(sql.raw(`SELECT ${columns}`)).then((r) => r.rows as Row[]),
      this.rows<{ key_id: string; name: string; recipient: Holder }>(
        "SELECT key_id, name, recipient FROM web.library_key_name",
      ),
    ]);
    const named = new Map(names.map((n) => [`${n.recipient} ${n.key_id}`, n]));
    const reported =
      (holder: Holder) =>
      (r: Row): LibraryKey => {
        named.delete(`${holder} ${r.key_id}`);
        return {
          keyId: r.key_id.trim(),
          holder,
          name: null,
          state: r.state,
          reason: r.reason,
          uid: r.uid === "" ? null : r.uid,
          label: r.okx_label,
          env: reportedEnv(r.env),
          ipBound: r.ip === null ? null : r.ip.length > 0,
          bound:
            r.bound_strategy === null || r.bound_slot === null
              ? null
              : { strategy: r.bound_strategy, slot: r.bound_slot },
        };
      };
    const all = new Map(names.map((n) => [`${n.recipient} ${n.key_id}`, n.name]));
    const keys = [...read.map(reported("supervisor")), ...trade.map(reported("signer"))];
    const pending = [...named.values()].map((n): LibraryKey => ({
      keyId: n.key_id,
      holder: n.recipient,
      name: null,
      state: "pending",
      reason: null,
      uid: null,
      label: null,
      env: null,
      ipBound: null,
      bound: null,
    }));
    return [...keys, ...pending].map((k) => ({
      ...k,
      name: all.get(`${k.holder} ${k.keyId}`) ?? null,
    }));
  }

  async accountNames(): Promise<Record<string, string>> {
    const rows = await this.rows<{ uid: string; name: string }>(
      "SELECT DISTINCT ON (body->>'subaccount_uid') body->>'subaccount_uid' AS uid, " +
        "body->>'subaccount' AS name FROM manifests WHERE body ? 'subaccount_uid' " +
        "ORDER BY body->>'subaccount_uid', submitted_at DESC",
    );
    return Object.fromEntries(rows.map((r) => [r.uid, r.name]));
  }

  async nameLibraryKey(
    keyId: string,
    name: string,
    recipient: Holder,
    request: string,
    user: string,
  ): Promise<void> {
    await this.main.query(
      "INSERT INTO web.library_key_name (key_id, name, recipient, request, named_by) " +
        "VALUES ($1, $2, $3, $4, $5) ON CONFLICT (key_id) DO UPDATE SET name = EXCLUDED.name, " +
        "recipient = EXCLUDED.recipient, request = EXCLUDED.request, " +
        "named_by = EXCLUDED.named_by, named_at = now()",
      [keyId, name, recipient, request, user],
    );
  }

  async storedBy(agent: string): Promise<number> {
    const [r] = await this.rows<{ n: string }>(
      "SELECT (SELECT count(*) FROM manifests WHERE submitted_by = $1) + " +
        "(SELECT count(*) FROM submissions WHERE agent = $1) AS n",
      [agent],
    );
    return Number(r?.n ?? 0);
  }

  async riskFile(name: string) {
    const [r] = await this.rows<{ name: string; hash: string; text: string }>(
      "SELECT name, hash, text FROM risk_files WHERE name = $1",
      [name],
    );
    return r ?? null;
  }

  // The item store ------------------------------------------------------------------------

  async pending(): Promise<PendingItem[]> {
    // Awaiting approval writes no receipt: an item is pending until its first one.
    const rows = await this.store
      .select({ id: items.id, body: items.body, submittedAt: items.submittedAt })
      .from(items)
      .where(
        and(
          sql`${items.body} -> 'action' ->> 'kind' <> 'cancel'`,
          sql`(${items.body} ->> 'expires_at')::timestamptz > now()`,
          notExists(
            this.store
              .select({ one: sql`1` })
              .from(receipts)
              .where(sql`${receipts.body} ->> 'item' = ${items.id}`),
          ),
        ),
      )
      .orderBy(asc(items.pos));
    return rows.map((r) => ({
      id: r.id,
      body: r.body as { [key: string]: Json },
      submittedAt: iso(r.submittedAt),
    }));
  }

  async heldItems(): Promise<HeldItem[]> {
    const result = await this.store.execute(sql`
      SELECT i.id, i.body, i.submitted_at, r.body ->> 'ts' AS approved_at,
        EXISTS (SELECT 1 FROM request_undos u WHERE u.request = i.id) AS undone
      FROM receipts r JOIN items i ON i.id = r.body ->> 'item'
      WHERE r.body ->> 'status' = 'accepted' AND NOT r.body ? 'detail'
        AND i.body -> 'action' ->> 'kind' <> 'cancel'
        AND r.written_at > now() - interval '15 minutes'
        AND NOT EXISTS (
          SELECT 1 FROM receipts later
          WHERE later.body ->> 'item' = i.id AND later.seq > r.seq)
      ORDER BY r.seq`);
    type Row = {
      id: string;
      body: { [key: string]: Json };
      submitted_at: Date | string;
      approved_at: string;
      undone: boolean;
    };
    return (result.rows as Row[]).map((r) => ({
      id: r.id,
      body: r.body,
      submittedAt: iso(r.submitted_at),
      approvedAt: r.approved_at,
      undone: r.undone,
    }));
  }

  async item(id: string): Promise<PendingItem | null> {
    const [r] = await this.store
      .select({ id: items.id, body: items.body, submittedAt: items.submittedAt })
      .from(items)
      .where(eq(items.id, id))
      .orderBy(asc(items.pos))
      .limit(1);
    return r === undefined
      ? null
      : { id: r.id, body: r.body as { [key: string]: Json }, submittedAt: iso(r.submittedAt) };
  }

  async approved(item: string): Promise<boolean> {
    const rows = await this.store
      .select({ one: sql`1` })
      .from(approvals)
      .where(eq(approvals.item, item))
      .limit(1);
    return rows.length > 0;
  }

  async rejections(kind: RejectionKind, targets: string[]): Promise<Rejection[]> {
    if (targets.length === 0) return [];
    const rows = await this.rows<{ target: string; reason: string | null; rejected_at: Date }>(
      "SELECT target, reason, rejected_at FROM web.rejection WHERE kind = $1 AND target = ANY($2)",
      [kind, targets],
    );
    return rows.map((r) => ({ target: r.target, reason: r.reason, at: iso(r.rejected_at) }));
  }

  async insertRejection(
    kind: RejectionKind,
    target: string,
    reason: string | null,
    user: string,
  ): Promise<boolean> {
    const { rowCount } = await this.main.query(
      "INSERT INTO web.rejection (kind, target, reason, rejected_by) VALUES ($1, $2, $3, $4) " +
        "ON CONFLICT (kind, target) DO NOTHING",
      [kind, target, reason, user],
    );
    return rowCount === 1;
  }

  async insertApproval(item: string, a: Assertion): Promise<void> {
    await this.store.insert(approvals).values({ item, ...a });
  }

  async insertKeyRequest(
    id: string,
    slot: string,
    recipient: string,
    body: Json,
    envelope: Json,
    a: Assertion,
  ): Promise<void> {
    await this.store
      .insert(keyRequests)
      .values({ id, role: slot, recipient, body, envelope, ...a });
  }

  async tightened(): Promise<TradingStateRow[]> {
    return this.rows<TradingStateRow>(
      "SELECT strategy, state, reason FROM trading_state WHERE state IN ('HALTED', 'REDUCING') ORDER BY strategy",
    );
  }

  async signerStatus(): Promise<SignerStatusRow | null> {
    const [row] = await this.store
      .select({ state: signerStatus.state, reason: signerStatus.reason })
      .from(signerStatus);
    return row ?? null;
  }

  async approvalPasskeys(): Promise<{ engine: PasskeyReport; signer: PasskeyReport }> {
    const [engine] = await this.rows<{ credential_id: string | null }>(
      "SELECT credential_id FROM approval_passkey",
    );
    const [signer] = await this.store
      .select({ credentialId: signerPasskey.credentialId })
      .from(signerPasskey);
    return {
      engine: engine ? { credentialId: engine.credential_id } : null,
      signer: signer ?? null,
    };
  }

  async insertResume(id: string, target: string, body: Json, a: Assertion): Promise<void> {
    await this.store.insert(resumes).values({ id, target, body, ...a });
  }

  async paused(strategy: string): Promise<boolean> {
    const rows = await this.rows("SELECT 1 FROM strategy_pause WHERE strategy = $1", [strategy]);
    return rows.length > 0;
  }

  async insertCloseRequest(id: string, strategy: string, body: Json, a: Assertion) {
    await this.store.insert(closeRequests).values({ id, strategy, body, ...a });
  }

  async insertPauseRequest(id: string, strategy: string, body: Json, a: Assertion) {
    await this.store.insert(pauseRequests).values({ id, strategy, body, ...a });
  }

  async insertUndo(request: string, by: string): Promise<void> {
    // Only these two columns: the role may insert no other (see insertOrderRequest).
    await this.store.execute(
      sql`INSERT INTO request_undos (request, undone_by) VALUES (${request}, ${by})
          ON CONFLICT (request) DO NOTHING`,
    );
  }

  async latestRequests(strategy: string, limit: number): Promise<HeldRequest[]> {
    const undone = (id: AnyPgColumn) =>
      sql<boolean>`EXISTS (SELECT 1 FROM ${requestUndos} WHERE ${requestUndos.request} = ${id})`;
    const [closes, pauses, engineResumes] = await Promise.all([
      this.store
        .select({
          id: closeRequests.id,
          at: closeRequests.submittedAt,
          undone: undone(closeRequests.id),
        })
        .from(closeRequests)
        .where(eq(closeRequests.strategy, strategy))
        .orderBy(desc(closeRequests.pos))
        .limit(limit),
      this.store
        .select({
          id: pauseRequests.id,
          at: pauseRequests.submittedAt,
          action: sql<string>`${pauseRequests.body}->>'action'`,
          undone: undone(pauseRequests.id),
        })
        .from(pauseRequests)
        .where(eq(pauseRequests.strategy, strategy))
        .orderBy(desc(pauseRequests.pos))
        .limit(limit),
      this.store
        .select({ id: resumes.id, at: resumes.submittedAt, undone: undone(resumes.id) })
        .from(resumes)
        .where(
          and(
            eq(resumes.target, "engine"),
            // A resume of every strategy (`*`) shows on each strategy's page too.
            sql`${resumes.body}->>'strategy' IN (${strategy}, '*')`,
          ),
        )
        .orderBy(desc(resumes.pos))
        .limit(limit),
    ]);
    const held: Omit<HeldRequest, "outcomes">[] = [
      ...closes.map((r) => ({
        id: r.id,
        kind: "close" as const,
        at: r.at.toISOString(),
        undone: r.undone,
      })),
      ...pauses.map((r) => ({
        id: r.id,
        kind: r.action === "resume" ? ("resume" as const) : ("pause" as const),
        at: r.at.toISOString(),
        undone: r.undone,
      })),
      ...engineResumes.map((r) => ({
        id: r.id,
        kind: "engine_resume" as const,
        at: r.at.toISOString(),
        undone: r.undone,
      })),
    ];
    const latest = held.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, limit);
    return this.withOutcomes(latest);
  }

  /** What the signer and the supervisor each reported became of these requests. */
  private async withOutcomes<R extends { id: string }>(
    latest: R[],
  ): Promise<(R & Pick<HeldRequest, "outcomes">)[]> {
    const said =
      latest.length === 0
        ? []
        : await this.store
            .select({
              request: requestOutcomes.request,
              writer: requestOutcomes.writer,
              outcome: requestOutcomes.outcome,
              reason: requestOutcomes.reason,
              at: requestOutcomes.at,
            })
            .from(requestOutcomes)
            .where(
              inArray(
                requestOutcomes.request,
                latest.map((r) => r.id),
              ),
            );
    return latest.map((r) => {
      const outcomes: HeldRequest["outcomes"] = {};
      for (const o of said) {
        if (o.request !== r.id || (o.writer !== "signer" && o.writer !== "supervisor")) continue;
        outcomes[o.writer] = {
          outcome: o.outcome as Outcome["outcome"],
          reason: o.reason,
          at: o.at.toISOString(),
        };
      }
      return { ...r, outcomes };
    });
  }

  /**
   * A human's change to one tunable limit (#72): unsigned for a lowering, which the signer
   * applies at once, or with the passkey's assertion for a raise, which it verifies and holds.
   */
  async insertLimitChange(id: string, strategy: string, body: Json, a: Assertion | null) {
    await this.store.insert(limitChanges).values({ id, strategy, body, ...(a ?? {}) });
  }

  /** The values in force of one strategy's tunable limits, as the signer last reported them. */
  async limitsInForce(strategy: string): Promise<(Omit<LimitRow, "cap"> & { manifest: string })[]> {
    const rows = await this.store
      .select()
      .from(limitsInForce)
      .where(eq(limitsInForce.strategy, strategy));
    return rows.map((r) => ({
      limit: r.limit as Tunable,
      manifest: r.manifest,
      inForce: r.value,
      setBy: r.setBy as LimitRow["setBy"],
      setAt: r.setAt?.toISOString() ?? null,
    }));
  }

  /** One strategy's latest limit changes, newest first, with what the signer said of each. */
  async latestLimitChanges(strategy: string, limit: number): Promise<LimitChange[]> {
    const rows = await this.store
      .select({
        id: limitChanges.id,
        at: limitChanges.submittedAt,
        body: limitChanges.body,
        signed: sql<boolean>`${limitChanges.signature} IS NOT NULL`,
        undone: sql<boolean>`EXISTS (SELECT 1 FROM ${requestUndos} WHERE ${requestUndos.request} = ${limitChanges.id})`,
      })
      .from(limitChanges)
      .where(eq(limitChanges.strategy, strategy))
      .orderBy(desc(limitChanges.pos))
      .limit(limit);
    return this.withOutcomes(
      rows.map((r) => {
        const body = r.body as { limit: Tunable; value: string };
        return {
          id: r.id,
          kind: "limit" as const,
          at: r.at.toISOString(),
          undone: r.undone,
          limit: body.limit,
          value: body.value,
          signed: r.signed,
        };
      }),
    );
  }

  async insertRegistration(id: string, strategy: string, body: Json, a: Assertion) {
    await this.store.insert(registrations).values({ id, strategy, body, ...a });
  }

  async insertOrderRequest(strategy: string, requestId: string, agent: string, body: Json) {
    // Only these four columns: the role may insert no other, and Drizzle would name every
    // column, the database-set ones as DEFAULT, which the grant refuses too.
    await this.store.execute(
      sql`INSERT INTO order_requests (strategy, request_id, agent, body)
          VALUES (${strategy}, ${requestId}, ${agent}, ${JSON.stringify(body)}::jsonb)
          ON CONFLICT (strategy, request_id) DO NOTHING`,
    );
  }

  private static request(r: {
    strategy: string;
    requestId: string;
    agent: string;
    body: unknown;
    requestedAt: Date;
    outcome: string | null;
    detail: string | null;
    decidedAt: Date | null;
    late: boolean;
  }): OrderRequestRow {
    return {
      ...r,
      body: r.body as Json,
      requestedAt: iso(r.requestedAt),
      outcome: r.outcome as OrderRequestRow["outcome"],
      decidedAt: r.decidedAt === null ? null : iso(r.decidedAt),
    };
  }

  private requestColumns() {
    return {
      strategy: orderRequests.strategy,
      requestId: orderRequests.requestId,
      agent: orderRequests.agent,
      body: orderRequests.body,
      requestedAt: orderRequests.requestedAt,
      outcome: orderRequests.outcome,
      detail: orderRequests.detail,
      decidedAt: orderRequests.decidedAt,
      late,
    };
  }

  async orderRequest(strategy: string, requestId: string): Promise<OrderRequestRow | null> {
    const [r] = await this.store
      .select(this.requestColumns())
      .from(orderRequests)
      .where(and(eq(orderRequests.strategy, strategy), eq(orderRequests.requestId, requestId)));
    return r === undefined ? null : PgConsoleTables.request(r);
  }

  async orderRequestsOf(strategy: string, limit: number): Promise<OrderRequestRow[]> {
    const rows = await this.store
      .select(this.requestColumns())
      .from(orderRequests)
      .where(eq(orderRequests.strategy, strategy))
      .orderBy(desc(orderRequests.pos))
      .limit(limit);
    return rows.map((r) => PgConsoleTables.request(r));
  }

  async waitingOf(agent: string): Promise<number> {
    const [r] = await this.store
      .select({ n: sql<number>`count(*)::int` })
      .from(orderRequests)
      .where(
        and(
          eq(orderRequests.agent, agent),
          isNull(orderRequests.outcome),
          sql`${orderRequests.requestedAt} > now() - order_request_ttl()`,
          notExists(
            this.store
              .select({ one: sql`1` })
              .from(items)
              .where(
                and(
                  eq(items.strategy, orderRequests.strategy),
                  eq(items.requestId, orderRequests.requestId),
                ),
              ),
          ),
        ),
      );
    return r?.n ?? 0;
  }

  private static written(r: {
    id: string;
    requestId: string | null;
    body: unknown;
    submittedAt: Date;
  }): WrittenItem {
    return { ...r, body: r.body as WrittenItem["body"], submittedAt: iso(r.submittedAt) };
  }

  async itemByRequest(strategy: string, requestId: string): Promise<WrittenItem | null> {
    const [r] = await this.store
      .select({
        id: items.id,
        requestId: items.requestId,
        body: items.body,
        submittedAt: items.submittedAt,
      })
      .from(items)
      .where(and(eq(items.strategy, strategy), eq(items.requestId, requestId)));
    return r === undefined ? null : PgConsoleTables.written(r);
  }

  async itemsOf(strategy: string, limit: number): Promise<WrittenItem[]> {
    const rows = await this.store
      .select({
        id: items.id,
        requestId: items.requestId,
        body: items.body,
        submittedAt: items.submittedAt,
      })
      .from(items)
      .where(eq(items.strategy, strategy))
      .orderBy(desc(items.pos))
      .limit(limit);
    return rows.map((r) => PgConsoleTables.written(r));
  }

  async receiptsOf(itemIds: string[]): Promise<ReceiptRow[]> {
    if (itemIds.length === 0) return [];
    const rows = await this.store
      .select({ body: receipts.body })
      .from(receipts)
      .where(inArray(sql`${receipts.body} ->> 'item'`, itemIds))
      .orderBy(asc(receipts.seq));
    return rows.map(({ body }) => {
      const b = body as {
        item: string;
        status: string;
        ts: string;
        detail?: string;
        fill?: { size: string; avg_price: string };
      };
      return {
        item: b.item,
        status: b.status,
        ts: b.ts,
        detail: b.detail ?? null,
        fill: b.fill ?? null,
      };
    });
  }

  // The run board ---------------------------------------------------------------------------

  async accounts(): Promise<AccountRow[]> {
    const rows = await this.rows<{
      strategy: string;
      ts: Date;
      equity: string | null;
      margin_ratio: string | null;
      positions: { instrument: string; contracts: string }[];
    }>(
      "SELECT strategy, ts, equity::text AS equity, margin_ratio::text AS margin_ratio, positions " +
        "FROM strategy_accounts ORDER BY strategy",
    );
    return rows.map((r) => ({
      strategy: r.strategy,
      ts: iso(r.ts),
      equity: r.equity,
      marginRatio: r.margin_ratio,
      positions: Array.isArray(r.positions) ? r.positions : [],
    }));
  }

  async opensAcceptedOn(day: string): Promise<Record<string, number>> {
    // A reprice names its parent; the chain ends at the order it reprices. Bounded, so a
    // malformed chain cannot loop.
    const result = await this.store.execute(sql`
      WITH RECURSIVE accepted AS (
        SELECT body ->> 'item' AS item FROM receipts
        WHERE body ->> 'status' = 'accepted' AND left(body ->> 'ts', 10) = ${day}
      ), chain AS (
        SELECT i.strategy, i.body -> 'action' AS action, 0 AS depth
        FROM accepted a JOIN items i ON i.id = a.item
        UNION ALL
        SELECT c.strategy, p.body -> 'action', c.depth + 1
        FROM chain c JOIN items p ON p.id = c.action ->> 'parent'
        WHERE c.action ->> 'kind' = 'reprice' AND c.depth < 100
      )
      SELECT strategy, count(*)::int AS n FROM chain
      WHERE action ->> 'kind' = 'open' GROUP BY strategy`);
    const rows = result.rows as { strategy: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.strategy, r.n]));
  }

  async recentOrders(limit: number, strategy?: string): Promise<RecentOrder[]> {
    const only = strategy === undefined ? sql`` : sql`WHERE i.strategy = ${strategy}`;
    // The latest receipt of each item, newest items first; then the item's order (or, for a
    // reprice or a cancel, its parent's) and its latest fill.
    const result = await this.store.execute(sql`
      SELECT l.body AS receipt, i.strategy, i.body -> 'action' AS action,
        p.body -> 'action' -> 'order' AS parent_order,
        (SELECT f.body -> 'fill' FROM receipts f
          WHERE f.body ->> 'item' = i.id AND f.body ? 'fill'
          ORDER BY f.seq DESC LIMIT 1) AS fill
      FROM (
        SELECT * FROM (
          SELECT DISTINCT ON (r.body ->> 'item') r.body, r.seq
          FROM receipts r JOIN items i ON i.id = r.body ->> 'item'
          ${only}
          ORDER BY r.body ->> 'item', r.seq DESC
        ) latest ORDER BY seq DESC LIMIT ${limit}
      ) l
      JOIN items i ON i.id = l.body ->> 'item'
      LEFT JOIN items p ON p.id = i.body -> 'action' ->> 'parent'
      ORDER BY l.seq DESC`);
    type Order = { instrument: string; side: string; size: string; price: string };
    type Row = {
      receipt: { item: string; status: string; ts: string; detail?: string };
      strategy: string;
      action: { kind: string; order?: Order; price?: string };
      parent_order: Order | null;
      fill: { size: string; avg_price: string } | null;
    };
    return (result.rows as Row[]).map((r) => {
      const order = r.action.order ?? r.parent_order;
      return {
        item: r.receipt.item,
        strategy: r.strategy,
        kind: r.action.kind,
        instrument: order?.instrument ?? null,
        side: order?.side ?? null,
        size: order?.size ?? null,
        price: r.action.price ?? order?.price ?? null,
        status: r.receipt.status,
        ts: r.receipt.ts,
        detail: r.receipt.detail ?? null,
        fill: r.fill ?? null,
      };
    });
  }

  // History of state and returns ------------------------------------------------------------

  async equitySince(since: string, stepSecs: number, strategy?: string): Promise<EquityPoint[]> {
    const rows = await this.rows<{ strategy: string; ts: Date; equity: string }>(
      "SELECT strategy, max(ts) AS ts, (array_agg(equity ORDER BY ts DESC))[1]::text AS equity " +
        "FROM equity_snapshots WHERE ts >= $1 AND ($3::text IS NULL OR strategy = $3) " +
        "GROUP BY strategy, date_bin(make_interval(secs => $2), ts, 'epoch'::timestamptz) " +
        "ORDER BY strategy, ts",
      [since, stepSecs, strategy ?? null],
    );
    return rows.map((r) => ({ strategy: r.strategy, ts: iso(r.ts), equity: r.equity }));
  }

  async equityAt(since: string): Promise<Record<string, string>> {
    const rows = await this.rows<{ strategy: string; equity: string }>(
      "SELECT DISTINCT ON (strategy) strategy, equity::text AS equity FROM equity_snapshots " +
        "WHERE ts >= $1 ORDER BY strategy, ts",
      [since],
    );
    return Object.fromEntries(rows.map((r) => [r.strategy, r.equity]));
  }

  async stateChanges(strategy: string, limit: number): Promise<StateChange[]> {
    const rows = await this.rows<{ strategy: string; ts: Date; state: string; reason: string }>(
      "SELECT strategy, changed_at AS ts, state, reason FROM trading_state_history " +
        "WHERE strategy IN ($1, '*') ORDER BY pos DESC LIMIT $2",
      [strategy, limit],
    );
    return rows.map((r) => ({
      ts: iso(r.ts),
      state: r.state,
      reason: r.reason,
      all: r.strategy === "*",
      act: null,
    }));
  }

  async requestChanges(strategy: string, limit: number): Promise<StateChange[]> {
    // An engine resume is left out: the trading state's own change already records it.
    const rows = await this.store
      .select({
        at: requestOutcomes.at,
        close: closeRequests.id,
        action: sql<string | null>`${pauseRequests.body}->>'action'`,
      })
      .from(requestOutcomes)
      .leftJoin(closeRequests, eq(closeRequests.id, requestOutcomes.request))
      .leftJoin(pauseRequests, eq(pauseRequests.id, requestOutcomes.request))
      .where(
        and(
          eq(requestOutcomes.strategy, strategy),
          eq(requestOutcomes.writer, "supervisor"),
          eq(requestOutcomes.outcome, "applied"),
          sql`(${closeRequests.id} IS NOT NULL OR ${pauseRequests.id} IS NOT NULL)`,
        ),
      )
      .orderBy(desc(requestOutcomes.pos))
      .limit(limit);
    return rows.map((r) => ({
      ts: r.at.toISOString(),
      state: "",
      // Every request the console stores is signed with the human's passkey.
      reason: "通行密钥",
      all: false,
      act: r.close !== null ? "close" : r.action === "resume" ? "resume" : "pause",
    }));
  }
}
