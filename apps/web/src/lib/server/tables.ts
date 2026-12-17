// Every row the console reads or writes, in one place. The main database holds the strategy
// list, what agents submitted, what each strategy declares of itself and the answers to presses;
// the item store holds items, the signing machine's receipts and what the console appends there
// (approvals, registrations, key requests, order requests, resumes, command requests, source
// enables, undos). Nothing here decides anything: `service.ts` does.
import { and, asc, desc, eq, inArray, isNull, notExists, sql } from "drizzle-orm";
import { bigserial, char, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import type pg from "pg";
import {
  approvals,
  items,
  keyRequests,
  orderRequests,
  commandRequests,
  receipts,
  registrations,
  requestOutcomes,
  requestUndos,
  resumes,
  signerPasskey,
  signerStatus,
} from "@sunshine/signer/store/schema";
import { reportedEnv, type Env } from "../env.ts";
import type { Arranged } from "../dashboard-layout.ts";
import type { Json } from "../json.ts";
import { libraryState, type Holder, type LibraryKey } from "../library.ts";
import { manifestHash, type Manifest } from "@sunshine/signer/contracts";
import type { CommandReply, Panel, Report } from "@sunshine/signer/contracts";
import type { HeldRequest, Outcome } from "../requests.ts";
import type { Lifecycle, LifecycleId } from "../lifecycle.ts";
import type { ReportRow } from "../run-board.ts";
import type { ItemStore } from "./db.ts";

/**
 * A human's passkey-signed enable or disable of a data source
 * (contracts/schemas/source_enable.schema.json; apps/signer/drizzle/0025_source_enables.sql).
 * The console appends one; the supervisor verifies the passkey, holds it for undo and then runs
 * or stops the source. The signing machine never reads it, so the table is described here.
 */
export const sourceEnables = pgTable("source_enables", {
  pos: bigserial("pos", { mode: "number" }).primaryKey(),
  id: char("id", { length: 64 }).notNull().unique(),
  strategy: text("strategy").notNull(),
  body: jsonb("body").notNull(),
  credentialId: text("credential_id").notNull(),
  authenticatorData: text("authenticator_data").notNull(),
  clientDataJson: text("client_data_json").notNull(),
  signature: text("signature").notNull(),
  submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
});

/** A source enable the console stored, with its hold's facts as a command press has them. */
export interface SourceEnableRow extends Pick<
  HeldRequest,
  "id" | "at" | "expires" | "undone" | "outcomes"
> {
  strategy: string;
  body: { [key: string]: Json };
}

export interface StrategyRow {
  id: string;
  /** A retired version 1 row's subaccount; an agent strategy's is that of its keys. */
  subaccount: string | null;
  kind: string;
  agent: string | null;
  config: Json;
  itemPublicKey: string | null;
  enabled: boolean;
  approvedHash: string | null;
  /** The environment its last enable chose, as the engine records it; null before it did. */
  env: Env | null;
  /** The library keys its last enable named, and the subaccount uid both belong to. */
  tradeKey: string | null;
  readKey: string | null;
  subaccountUid: string | null;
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
  /** The item's nonce, its number in Telegram (`#7`); null when it has none. */
  nonce: number | null;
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
  /**
   * Whether the human rejected it on the console (web.rejection, read by the service): the
   * signer never learns of that and lets the item expire.
   */
  rejected: boolean;
}

/** An order the human approved that the signer still holds before placing it. */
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

/** What a verifier said about its approval passkey at start; null when it has not said. */
export type PasskeyReport = { credentialId: string | null } | null;

export interface SignerStatusRow {
  state: string;
  reason: string;
}

export type ContentKind = "code_bundle";

/** What a human may reject: an order waiting for approval, or a strategy version. */
export type RejectionKind = "item" | "manifest";

/** A human's rejection of an item or a manifest version, as the console's schema has it. */
export interface Rejection {
  target: string;
  reason: string | null;
  at: string;
}

/** A dashboard card an agent proposed, as the console's schema keeps it. */
export interface CardRow {
  id: string;
  source: string;
  card: Json;
  submittedBy: string;
  createdAt: string;
  /** When a human chose to show it; null while it is only proposed. */
  shownAt: string | null;
}

export interface ConsoleTables {
  strategies(): Promise<StrategyRow[]>;
  createAgentStrategy(id: string, agent: string): Promise<void>;
  insertManifest(hash: string, strategy: string, body: Json, agent: string): Promise<void>;
  manifest(hash: string): Promise<StoredManifest | null>;
  manifestsOf(strategy: string): Promise<StoredManifest[]>;
  /** Every manifest's hash by strategy, each strategy's in the order they were submitted. */
  versionOrder(): Promise<{ strategy: string; hash: string }[]>;
  newestManifests(): Promise<StoredManifest[]>;
  insertContent(kind: ContentKind, hash: string, body: Json, agent: string): Promise<void>;
  content(kind: ContentKind, hash: string): Promise<Json | null>;
  submitted(kind: ContentKind, hash: string, agent: string): Promise<boolean>;
  insertEnableRequest(strategy: string, manifest: string, agent: string): Promise<void>;
  enableRequests(): Promise<EnableRequestRow[]>;
  storedBy(agent: string): Promise<number>;

  pending(): Promise<PendingItem[]>;
  /**
   * Orders approved in the last 15 minutes whose only receipt is the signer's `accepted`, written
   * at approval: what it still holds before placing them, oldest first. A cancel goes out at once
   * and is left out.
   */
  heldItems(): Promise<HeldItem[]>;
  /** One item as the item store has it, whatever became of it since. */
  item(id: string): Promise<PendingItem | null>;
  /** Whether an approval names the item: the signer acts on it whatever the console says. */
  approved(item: string): Promise<boolean>;
  insertApproval(item: string, a: Assertion): Promise<void>;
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
  /** What the signer last published about itself; null before it ever has. */
  signerStatus(): Promise<SignerStatusRow | null>;
  /** The approval passkey the supervisor and the signer each say they were deployed with. */
  approvalPasskeys(): Promise<{ engine: PasskeyReport; signer: PasskeyReport }>;
  insertResume(id: string, target: string, body: Json, a: Assertion): Promise<void>;
  /** What the strategy last declared of its commands; null before it did. */
  panel(strategy: string): Promise<Panel | null>;
  insertCommandRequest(id: string, strategy: string, body: Json, a: Assertion): Promise<void>;
  insertSourceEnable(id: string, strategy: string, body: Json, a: Assertion): Promise<void>;
  /**
   * The latest source enables, newest first, of one source or of all, each with whether a human
   * undid it and what the supervisor said became of it.
   */
  sourceEnables(strategy?: string): Promise<SourceEnableRow[]>;
  /** An undo of a request in its hold; a request undone already keeps its first undo. */
  insertUndo(request: string, by: string): Promise<void>;
  /**
   * The strategy's latest command presses, newest first, at most `limit`, each with what the
   * supervisor said became of it (request_outcomes) and the strategy's answer.
   */
  latestRequests(strategy: string, limit: number): Promise<HeldRequest[]>;
  /** The strategy's latest registration, with the signer's latest receipt about it. */
  latestRegistration(strategy: string): Promise<RegistrationRow | null>;
  /** The signer's latest receipt naming a registration; null before it decided anything. */
  decisionOn(registration: string): Promise<RegistrationRow["decision"]>;
  /**
   * For each manifest named, what became of the latest enable a human signed for it: the
   * signer's latest receipt on it, or null while it decided nothing. A manifest nobody signed
   * an enable for is absent.
   */
  enableDecisions(manifests: string[]): Promise<Map<string, RegistrationRow["decision"]>>;
  /**
   * Every library key either holder reported on (the signer's trade keys in the item store, the
   * supervisor's read keys in the main database), and each key added here that neither has yet,
   * with the name the human gave it.
   */
  libraryKeys(): Promise<LibraryKey[]>;
  /** Records a key the human added, with its name if they gave one; a later add renames it. */
  nameLibraryKey(
    keyId: string,
    name: string | null,
    recipient: Holder,
    request: string,
    user: string,
  ): Promise<void>;
  /** Renames a library key on this console only; null takes its name away. */
  renameLibraryKey(keyId: string, holder: Holder, name: string | null, user: string): Promise<void>;
  /** The names given to OKX sub-accounts here, by uid. */
  subaccountNames(): Promise<Record<string, string>>;
  /** Names a sub-account on this console only; null takes its name away. */
  nameSubaccount(uid: string, name: string | null, user: string): Promise<void>;
  /** Writes the request unless one is there under the same strategy and request id. */
  insertOrderRequest(strategy: string, requestId: string, agent: string, body: Json): Promise<void>;
  orderRequest(strategy: string, requestId: string): Promise<OrderRequestRow | null>;
  orderRequestsOf(strategy: string, limit: number): Promise<OrderRequestRow[]>;
  /** An agent's requests no host has decided yet, and that may still be placed. */
  waitingOf(agent: string): Promise<number>;
  itemByRequest(strategy: string, requestId: string): Promise<WrittenItem | null>;
  itemsOf(strategy: string, limit: number): Promise<WrittenItem[]>;
  receiptsOf(itemIds: string[]): Promise<ReceiptRow[]>;

  /** Each strategy's latest report and its warden's heartbeat. */
  reports(): Promise<ReportRow[]>;
  /** What runs of a strategy, as the supervisor stored it; null while it stored nothing. */
  lifecycle(strategy: string): Promise<Lifecycle | null>;
  /** A human asked for a new report (刷新); it moves nothing, so it needs no passkey. */
  askReport(strategy: string): Promise<void>;
  /** The cards no human removed, in the order they were proposed. */
  cards(): Promise<CardRow[]>;
  /**
   * Stores a card as proposed. An id its agent already used is proposed afresh unless a human is
   * showing it; false when the id is another agent's, or shown.
   */
  proposeCard(id: string, source: string, card: Json, agent: string): Promise<boolean>;
  showCard(id: string): Promise<boolean>;
  removeCard(id: string): Promise<boolean>;
  /** The dashboard layouts kept for a human, by breakpoint, as stored. */
  layouts(user: string): Promise<{ breakpoint: string; items: Json }[]>;
  saveLayout(user: string, breakpoint: Arranged, items: Json): Promise<void>;
  clearLayouts(user: string): Promise<void>;
  /**
   * The reports a strategy's warden kept since `since`, oldest first: at most `points`, the
   * latest of each equal stretch of the time, so a long history reads as fast as a short one.
   */
  reportHistory(
    strategy: string,
    since: Date,
    points: number,
  ): Promise<{ madeAt: string; report: Json }[]>;
  /** The latest orders, one row each with its latest receipt, of one strategy or of all. */
  recentOrders(limit: number, strategy?: string): Promise<RecentOrder[]>;
}

const iso = (t: Date | string | null): string =>
  t === null ? "" : (t instanceof Date ? t : new Date(t)).toISOString();

const CONTENT_TABLE: Record<ContentKind, string> = {
  code_bundle: "code_bundles",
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
      env: string | null;
      trade_key: string | null;
      read_key: string | null;
      subaccount_uid: string | null;
    }>(
      // The columns an enable sets are read from the row as JSON, so a database the engine has
      // not given them yet reads as null rather than failing.
      "SELECT id, subaccount, kind, agent, config, item_public_key, enabled, approved_hash, " +
        "to_jsonb(s) ->> 'env' AS env, " +
        "to_jsonb(s) ->> 'trade_key' AS trade_key, to_jsonb(s) ->> 'read_key' AS read_key, " +
        "to_jsonb(s) ->> 'subaccount_uid' AS subaccount_uid FROM strategies s ORDER BY id",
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
      env: reportedEnv(r.env),
      tradeKey: r.trade_key,
      readKey: r.read_key,
      subaccountUid: r.subaccount_uid,
    }));
  }

  async createAgentStrategy(id: string, agent: string): Promise<void> {
    await this.main.query(
      "INSERT INTO strategies (id, strategy_path, config_path, config, kind, agent) " +
        "VALUES ($1, 'agent', 'agent', '{}', 'agent', $2) ON CONFLICT (id) DO NOTHING",
      [id, agent],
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

  async versionOrder(): Promise<{ strategy: string; hash: string }[]> {
    return this.rows<{ strategy: string; hash: string }>(
      "SELECT strategy, hash FROM manifests ORDER BY strategy, submitted_at, hash",
    );
  }

  async newestManifests(): Promise<StoredManifest[]> {
    const rows = await this.rows<Parameters<typeof PgConsoleTables.stored>[0]>(
      "SELECT DISTINCT ON (strategy) hash, strategy, body, submitted_by, submitted_at " +
        "FROM manifests ORDER BY strategy, submitted_at DESC, hash DESC",
    );
    return rows.map((r) => PgConsoleTables.stored(r));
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
    // The agent's name as a human gave it here, for the supervisor's notice: it cannot read
    // this console's schema.
    await this.main.query(
      "INSERT INTO enable_requests (strategy, manifest, requested_by, requester_name) " +
        "VALUES ($1, $2, $3, (SELECT name FROM web.agent WHERE id = $3))",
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

  async enableDecisions(manifests: string[]): Promise<Map<string, RegistrationRow["decision"]>> {
    const out = new Map<string, RegistrationRow["decision"]>();
    if (manifests.length === 0) return out;
    const wanted = new Set(manifests);
    // An enable carries the whole manifest; its hash is computed here, as everywhere else.
    const rows = await this.store
      .select({ id: registrations.id, body: registrations.body })
      .from(registrations)
      .where(eq(sql`${registrations.body} ->> 'action'`, "enable"))
      .orderBy(desc(registrations.pos));
    for (const r of rows) {
      const m = (r.body as { manifest?: unknown }).manifest;
      if (typeof m !== "object" || m === null) continue;
      const hash = manifestHash(m as Manifest);
      if (wanted.has(hash) && !out.has(hash)) out.set(hash, await this.decisionOn(r.id));
    }
    return out;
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

  async libraryKeys(): Promise<LibraryKey[]> {
    type Row = {
      key_id: string;
      state: Exclude<LibraryKey["state"], "pending">;
      reason: string | null;
      uid: string | null;
      okx_label: string | null;
      env: string | null;
      ip: string[] | null;
      bound_strategy: string | null;
      request: string;
    };
    // `env` as JSON, as in strategies(): a holder that does not report it yet reads as null.
    const columns =
      "key_id, state, reason, uid, okx_label, to_jsonb(l) ->> 'env' AS env, ip, " +
      "bound_strategy, request FROM library_status l";
    const [read, trade, names] = await Promise.all([
      this.rows<Row>(`SELECT ${columns}`),
      this.store.execute(sql.raw(`SELECT ${columns}`)).then((r) => r.rows as Row[]),
      this.rows<{ key_id: string; name: string | null; recipient: Holder; request: string | null }>(
        "SELECT key_id, name, recipient, request FROM web.library_key_name",
      ),
    ]);
    const named = new Map(names.map((n) => [`${n.recipient} ${n.key_id}`, n]));
    const reported =
      (holder: Holder) =>
      (r: Row): LibraryKey => {
        const n = named.get(`${holder} ${r.key_id}`);
        named.delete(`${holder} ${r.key_id}`);
        return {
          keyId: r.key_id.trim(),
          holder,
          name: null,
          state: libraryState(r.state, r.request, n?.request ?? null),
          reason: r.reason,
          uid: r.uid === "" ? null : r.uid,
          label: r.okx_label,
          env: reportedEnv(r.env),
          ipBound: r.ip === null ? null : r.ip.length > 0,
          bound: r.bound_strategy === null ? null : { strategy: r.bound_strategy },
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

  async nameLibraryKey(
    keyId: string,
    name: string | null,
    recipient: Holder,
    request: string,
    user: string,
  ): Promise<void> {
    await this.main.query(
      "INSERT INTO web.library_key_name (key_id, name, recipient, request, named_by) " +
        "VALUES ($1, $2, $3, $4, $5) ON CONFLICT (key_id) DO UPDATE SET " +
        // Added again without a name: the name it had stays.
        "name = COALESCE(EXCLUDED.name, web.library_key_name.name), " +
        "recipient = EXCLUDED.recipient, request = EXCLUDED.request, " +
        "named_by = EXCLUDED.named_by, named_at = now()",
      [keyId, name, recipient, request, user],
    );
  }

  async renameLibraryKey(
    keyId: string,
    holder: Holder,
    name: string | null,
    user: string,
  ): Promise<void> {
    await this.main.query(
      "INSERT INTO web.library_key_name (key_id, name, recipient, named_by) " +
        "VALUES ($1, $2, $3, $4) ON CONFLICT (key_id) DO UPDATE SET name = EXCLUDED.name, " +
        "named_by = EXCLUDED.named_by, named_at = now()",
      [keyId, name, holder, user],
    );
  }

  async subaccountNames(): Promise<Record<string, string>> {
    const rows = await this.rows<{ uid: string; name: string }>(
      "SELECT uid, name FROM web.subaccount_name",
    );
    return Object.fromEntries(rows.map((r) => [r.uid, r.name]));
  }

  async nameSubaccount(uid: string, name: string | null, user: string): Promise<void> {
    if (name === null) {
      await this.main.query("DELETE FROM web.subaccount_name WHERE uid = $1", [uid]);
      return;
    }
    await this.main.query(
      "INSERT INTO web.subaccount_name (uid, name, named_by) VALUES ($1, $2, $3) " +
        "ON CONFLICT (uid) DO UPDATE SET name = EXCLUDED.name, named_by = EXCLUDED.named_by, " +
        "named_at = now()",
      [uid, name, user],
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

  // The item store ------------------------------------------------------------------------

  async pending(): Promise<PendingItem[]> {
    // Awaiting approval writes no receipt: an item is pending until the human approves it or
    // the signer writes its first one.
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
          // Approved and not yet taken up by the signer: it no longer waits for the human.
          notExists(
            this.store
              .select({ one: sql`1` })
              .from(approvals)
              .where(eq(approvals.item, items.id)),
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
      WHERE r.body ->> 'status' = 'accepted'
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

  async panel(strategy: string): Promise<Panel | null> {
    const [r] = await this.rows<{ panel: Panel }>(
      "SELECT panel FROM strategy_panels WHERE strategy = $1",
      [strategy],
    );
    return r?.panel ?? null;
  }

  async insertCommandRequest(id: string, strategy: string, body: Json, a: Assertion) {
    await this.store.insert(commandRequests).values({ id, strategy, body, ...a });
  }

  async insertSourceEnable(id: string, strategy: string, body: Json, a: Assertion) {
    await this.store.insert(sourceEnables).values({ id, strategy, body, ...a });
  }

  async sourceEnables(strategy?: string): Promise<SourceEnableRow[]> {
    const rows = await this.store
      .select({
        id: sourceEnables.id,
        strategy: sourceEnables.strategy,
        at: sourceEnables.submittedAt,
        body: sourceEnables.body,
        undone: sql<boolean>`EXISTS (SELECT 1 FROM ${requestUndos} WHERE ${requestUndos.request} = ${sourceEnables.id})`,
      })
      .from(sourceEnables)
      .where(strategy === undefined ? undefined : eq(sourceEnables.strategy, strategy))
      .orderBy(desc(sourceEnables.pos))
      .limit(200);
    return this.withOutcomes(
      rows.map((r) => {
        const body = r.body as { [key: string]: Json };
        return {
          id: r.id,
          strategy: r.strategy,
          body,
          at: r.at.toISOString(),
          expires: typeof body.expires_at === "string" ? body.expires_at : "",
          undone: r.undone,
        };
      }),
    );
  }

  async insertUndo(request: string, by: string): Promise<void> {
    // Only these two columns: the role may insert no other (see insertOrderRequest).
    await this.store.execute(
      sql`INSERT INTO request_undos (request, undone_by) VALUES (${request}, ${by})
          ON CONFLICT (request) DO NOTHING`,
    );
  }

  async latestRequests(strategy: string, limit: number): Promise<HeldRequest[]> {
    const presses = await this.store
      .select({
        id: commandRequests.id,
        at: commandRequests.submittedAt,
        body: commandRequests.body,
        undone: sql<boolean>`EXISTS (SELECT 1 FROM ${requestUndos} WHERE ${requestUndos.request} = ${commandRequests.id})`,
      })
      .from(commandRequests)
      .where(eq(commandRequests.strategy, strategy))
      .orderBy(desc(commandRequests.pos))
      .limit(limit);
    // The strategy's answers are in the main database, where its warden writes them.
    const answers =
      presses.length === 0
        ? []
        : await this.rows<{ request: string; reply: CommandReply }>(
            "SELECT request, reply FROM strategy_commands " +
              "WHERE request = ANY($1) AND reply IS NOT NULL",
            [presses.map((p) => p.id)],
          );
    const reply = new Map(answers.map((a) => [a.request, a.reply]));
    return this.withOutcomes(
      presses.map((p) => {
        const b = p.body as {
          command: string;
          data: string | null;
          text: string;
          expires_at: string;
        };
        return {
          id: p.id,
          command: b.command,
          data: b.data,
          text: b.text,
          at: p.at.toISOString(),
          expires: b.expires_at,
          undone: p.undone,
          reply: reply.get(p.id) ?? null,
        };
      }),
    );
  }

  /** What the supervisor reported became of these requests. */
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
        if (o.request !== r.id || o.writer !== "supervisor") continue;
        outcomes[o.writer] = {
          outcome: o.outcome as Outcome["outcome"],
          reason: o.reason,
          at: o.at.toISOString(),
        };
      }
      return { ...r, outcomes };
    });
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

  async reports(): Promise<ReportRow[]> {
    const rows = await this.rows<{
      strategy: string;
      report: Report | null;
      made_at: Date | null;
      beat_at: Date | null;
    }>("SELECT strategy, report, made_at, beat_at FROM strategy_reports ORDER BY strategy");
    return rows.map((r) => ({
      strategy: r.strategy,
      report: r.report,
      madeAt: r.made_at === null ? null : iso(r.made_at),
      beatAt: r.beat_at === null ? null : iso(r.beat_at),
    }));
  }

  async lifecycle(strategy: string): Promise<Lifecycle | null> {
    const [r] = await this.rows<{ state: LifecycleId; entered_at: Date; restart_at: Date | null }>(
      "SELECT state, entered_at, restart_at FROM strategy_lifecycle WHERE strategy = $1",
      [strategy],
    );
    if (r === undefined) return null;
    return {
      state: r.state,
      since: iso(r.entered_at),
      ...(r.restart_at === null ? {} : { restartAt: iso(r.restart_at) }),
    };
  }

  async askReport(strategy: string): Promise<void> {
    await this.rows(
      "INSERT INTO strategy_reports (strategy, refresh_asked_at) VALUES ($1, now()) " +
        "ON CONFLICT (strategy) DO UPDATE SET refresh_asked_at = EXCLUDED.refresh_asked_at",
      [strategy],
    );
  }

  async reportHistory(
    strategy: string,
    since: Date,
    points: number,
  ): Promise<{ madeAt: string; report: Json }[]> {
    const stretch = Math.max(1, (Date.now() - since.getTime()) / 1000 / points);
    const rows = await this.rows<{ made_at: Date; report: Json }>(
      "SELECT made_at, report FROM (" +
        "SELECT DISTINCT ON (stretch) made_at, report FROM (" +
        // Thinned only when there are more readings than points: a young history is read whole.
        "SELECT made_at, report, CASE WHEN count(*) OVER () <= $4 THEN extract(epoch FROM made_at) " +
        "ELSE floor(extract(epoch FROM made_at - $2) / $3) END AS stretch " +
        "FROM strategy_report_history WHERE strategy = $1 AND made_at >= $2) h " +
        "ORDER BY stretch, made_at DESC) latest ORDER BY made_at",
      [strategy, since, stretch, points],
    );
    return rows.map((r) => ({ madeAt: iso(r.made_at), report: r.report }));
  }

  async cards(): Promise<CardRow[]> {
    const rows = await this.rows<{
      id: string;
      source: string;
      card: Json;
      submitted_by: string;
      created_at: Date;
      shown_at: Date | null;
    }>(
      "SELECT id, source, card, submitted_by, created_at, shown_at FROM web.dashboard_card " +
        "WHERE removed_at IS NULL ORDER BY created_at, id",
    );
    return rows.map((r) => ({
      id: r.id,
      source: r.source,
      card: r.card,
      submittedBy: r.submitted_by,
      createdAt: iso(r.created_at),
      shownAt: r.shown_at === null ? null : iso(r.shown_at),
    }));
  }

  async proposeCard(id: string, source: string, card: Json, agent: string): Promise<boolean> {
    const { rowCount } = await this.main.query(
      "INSERT INTO web.dashboard_card AS c (id, source, card, submitted_by) VALUES ($1, $2, $3, $4) " +
        "ON CONFLICT (id) DO UPDATE SET source = EXCLUDED.source, card = EXCLUDED.card, " +
        "created_at = now(), shown_at = NULL, removed_at = NULL " +
        "WHERE c.submitted_by = EXCLUDED.submitted_by AND (c.shown_at IS NULL OR c.removed_at IS NOT NULL)",
      [id, source, JSON.stringify(card), agent],
    );
    return rowCount === 1;
  }

  async showCard(id: string): Promise<boolean> {
    const { rowCount } = await this.main.query(
      "UPDATE web.dashboard_card SET shown_at = now() " +
        "WHERE id = $1 AND shown_at IS NULL AND removed_at IS NULL",
      [id],
    );
    return rowCount === 1;
  }

  async removeCard(id: string): Promise<boolean> {
    const { rowCount } = await this.main.query(
      "UPDATE web.dashboard_card SET removed_at = now() WHERE id = $1 AND removed_at IS NULL",
      [id],
    );
    return rowCount === 1;
  }

  async layouts(user: string): Promise<{ breakpoint: string; items: Json }[]> {
    return this.rows(
      "SELECT breakpoint, items FROM web.dashboard_layout WHERE user_id = $1 ORDER BY breakpoint",
      [user],
    );
  }

  async saveLayout(user: string, breakpoint: Arranged, items: Json): Promise<void> {
    await this.main.query(
      "INSERT INTO web.dashboard_layout (user_id, breakpoint, items) VALUES ($1, $2, $3) " +
        "ON CONFLICT (user_id, breakpoint) DO UPDATE SET items = EXCLUDED.items, updated_at = now()",
      [user, breakpoint, JSON.stringify(items)],
    );
  }

  async clearLayouts(user: string): Promise<void> {
    await this.main.query("DELETE FROM web.dashboard_layout WHERE user_id = $1", [user]);
  }

  async recentOrders(limit: number, strategy?: string): Promise<RecentOrder[]> {
    const only = strategy === undefined ? sql`` : sql`WHERE i.strategy = ${strategy}`;
    // The latest receipt of each item, newest items first; then the item's order (or, for a
    // reprice or a cancel, its parent's) and its latest fill.
    const result = await this.store.execute(sql`
      SELECT l.body AS receipt, i.strategy, i.body -> 'action' AS action, i.body -> 'nonce' AS nonce,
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
      nonce: unknown;
      strategy: string;
      action: { kind: string; order?: Order; price?: string };
      parent_order: Order | null;
      fill: { size: string; avg_price: string } | null;
    };
    return (result.rows as Row[]).map((r) => {
      const order = r.action.order ?? r.parent_order;
      return {
        item: r.receipt.item,
        nonce: Number.isSafeInteger(r.nonce) ? (r.nonce as number) : null,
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
        rejected: false,
      };
    });
  }
}
