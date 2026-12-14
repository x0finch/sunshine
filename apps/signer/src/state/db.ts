// The signer's own database (state/schema.ts). It is on the order path: every write that must
// land before the venue is called is one transaction here, and a failure stops the signer
// instead of falling back to memory or a file.
import { asc, eq, lt } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { ChainHead } from "../chain.ts";
import type { Manifest } from "../contracts.ts";
import type { Sealed } from "../codec.ts";
import type { Env, ReceiptBody } from "../types.ts";
import {
  items,
  libraryKeys,
  meta,
  nonces,
  outbox,
  registry,
  requestIds,
  vaultUsed,
} from "./schema.ts";

/** Node-postgres in production, PGlite in the unit tests: the same SQL either way. */
export type StateDatabase = PgDatabase<PgQueryResultHKT>;

export const MIGRATIONS = new URL("../../drizzle-signer", import.meta.url).pathname;

export interface Rebuild {
  waiting: string[];
  placing: string[];
  /**
   * The signer's own database was lost, so it cannot know which approved orders it handed to
   * the venue: each is asked about. Stored with the rebuild, so a crash before it commits
   * rebuilds the same way again.
   */
  lost?: boolean;
}

export interface Meta {
  head: ChainHead | null;
  tightenOnly: string | null;
  registrationPos: number;
  rebuild: Rebuild | null;
}

/** A strategy a human put live; null once taken off. */
export type RegistryEntry = {
  publicKey: string;
  manifest: Manifest;
  env: Env;
  /** The library key id of its trade key. */
  tradeKey: string;
  /** The venue uid of the subaccount its keys belong to. */
  uid: string;
} | null;

/** The trade key a strategy's last enable named, kept after a disable for its orders. */
export interface TradeKeyUse {
  keyId: string;
  uid: string;
  env: Env;
}

export interface ItemRow {
  pos: number;
  id: string | null;
  record: unknown;
  /** The order machine's state value and context, as resolveState takes them back. */
  state: unknown;
  context: unknown;
  /** The order the item puts at the venue once its checks passed; null before or for a cancel. */
  order: unknown;
}

/** A request id a strategy used, and the item that used it. */
export interface UsedRequest {
  strategy: string;
  requestId: string;
  item: string;
}

/** Everything one state change writes, committed together or not at all. */
export interface Change {
  meta?: Partial<Meta>;
  nonces?: Record<string, number>;
  /** Each at most once: a second use of one is refused by the primary key, never overwritten. */
  requests?: UsedRequest[];
  registry?: Record<string, RegistryEntry>;
  items?: ItemRow[];
  /** Sealed receipts; the head in `meta` must already include them. */
  receipts?: Sealed<ReceiptBody>[];
  /** Request ids marked used; marks that expired before `now` are dropped in the same commit. */
  vault?: { used?: { request: string; expiresAt: string }[]; now?: Date };
  /** Key library entries stored or removed, committed with their request marked used. */
  library?: LibraryEntry[];
}

/**
 * A key library entry: a trade key sealed under its key id, or a removed key's row without it.
 * `reported` is what OKX said of the key when it was last asked.
 */
export interface LibraryEntry {
  keyId: string;
  /** venue_refused: held, but a re-check found the venue no longer allows it; out of use. */
  state: "stored" | "venue_refused" | "removed";
  sealed: { iv: string; ct: string } | null;
  request: string;
  reported: unknown;
  checkedAt: Date;
  /** Why the venue refused it, or what the last re-check could not tell; null otherwise. */
  reason?: string | null;
}

export interface Loaded {
  meta: Meta;
  nonces: Record<string, number>;
  requests: UsedRequest[];
  registry: Record<string, RegistryEntry>;
  /** The trade key of each strategy's last enable, live or taken off. */
  tradeKeys: Record<string, TradeKeyUse>;
  items: ItemRow[];
  outbox: Sealed<ReceiptBody>[];
}

export class StateDb {
  readonly db: StateDatabase;

  constructor(db: StateDatabase) {
    this.db = db;
  }

  async load(): Promise<Loaded | null> {
    const [m] = await this.db.select().from(meta).limit(1);
    if (m === undefined) return null;
    const n = await this.db.select().from(nonces);
    const q = await this.db.select().from(requestIds);
    const r = await this.db.select().from(registry);
    const i = await this.db.select().from(items).orderBy(asc(items.pos));
    const o = await this.db.select().from(outbox).orderBy(asc(outbox.seq));
    const enabled = (x: (typeof r)[number]): RegistryEntry => {
      const m = x.manifest as Manifest | null;
      // A strategy enabled before an enable named its keys is legacy: it trades no more.
      if (x.publicKey === null || x.tradeKey === null || x.uid === null || m?.version !== 2) {
        return null;
      }
      return {
        publicKey: x.publicKey,
        manifest: m,
        env: x.env === "live" ? "live" : "demo",
        tradeKey: x.tradeKey,
        uid: x.uid,
      };
    };
    return {
      meta: {
        head: m.headSeq === null || m.headId === null ? null : { seq: m.headSeq, id: m.headId },
        tightenOnly: m.tightenOnly,
        registrationPos: m.registrationPos,
        rebuild: (m.rebuild as Rebuild | null) ?? null,
      },
      nonces: Object.fromEntries(n.map((x) => [x.strategy, x.next])),
      requests: q.map((x) => ({ strategy: x.strategy, requestId: x.requestId, item: x.item })),
      registry: Object.fromEntries(r.map((x) => [x.strategy, enabled(x)])),
      tradeKeys: Object.fromEntries(
        r.flatMap((x) =>
          x.tradeKey === null || x.uid === null
            ? []
            : [
                [
                  x.strategy,
                  { keyId: x.tradeKey, uid: x.uid, env: x.env === "live" ? "live" : "demo" },
                ],
              ],
        ),
      ),
      items: i.map((x) => ({
        pos: x.pos,
        id: x.id,
        record: x.record,
        state: x.state,
        context: x.context,
        order: x.order,
      })),
      outbox: o.map((x) => ({ id: x.id, body: x.body as ReceiptBody, signature: x.signature })),
    };
  }

  /** The trade key of each strategy's last enable, and whether it is enabled now, as `load` reads it. */
  async tradeKeyUses(): Promise<Map<string, TradeKeyUse & { enabled: boolean }>> {
    const loaded = await this.load();
    const out = new Map<string, TradeKeyUse & { enabled: boolean }>();
    for (const [strategy, use] of Object.entries(loaded?.tradeKeys ?? {})) {
      out.set(strategy, { ...use, enabled: loaded?.registry[strategy] != null });
    }
    return out;
  }

  async commit(change: Change): Promise<void> {
    await this.db.transaction((tx) => write(tx, change));
  }

  /** The receipt is in the item store now. */
  async delivered(seq: number): Promise<void> {
    await this.db.delete(outbox).where(eq(outbox.seq, seq));
  }

  async libraryEntries(): Promise<LibraryEntry[]> {
    const rows = await this.db.select().from(libraryKeys).orderBy(asc(libraryKeys.keyId));
    return rows.map((r) => ({
      keyId: r.keyId,
      state: r.state === "stored" || r.state === "venue_refused" ? r.state : "removed",
      sealed: r.iv === null || r.ct === null ? null : { iv: r.iv, ct: r.ct },
      request: r.request,
      reported: r.reported,
      checkedAt: r.checkedAt,
      reason: r.reason,
    }));
  }

  async vaultUsed(request: string): Promise<boolean> {
    const rows = await this.db
      .select({ r: vaultUsed.request })
      .from(vaultUsed)
      .where(eq(vaultUsed.request, request));
    return rows.length > 0;
  }

  /** Marks a request used, dropping the marks that expired before `now`. */
  async vaultMarkUsed(request: string, expiresAt: string, now: Date): Promise<void> {
    await this.commit({ vault: { used: [{ request, expiresAt }], now } });
  }
}

async function write(tx: StateDatabase, change: Change): Promise<void> {
  // An expired request is refused by its expiry before its mark is looked up, so the mark can go.
  if (change.vault?.now !== undefined) {
    await tx.delete(vaultUsed).where(lt(vaultUsed.expiresAt, change.vault.now));
  }
  for (const { request, expiresAt } of change.vault?.used ?? []) {
    await tx
      .insert(vaultUsed)
      .values({ request, expiresAt: new Date(expiresAt) })
      .onConflictDoNothing();
  }
  for (const e of change.library ?? []) {
    const v = {
      state: e.state,
      iv: e.sealed?.iv ?? null,
      ct: e.sealed?.ct ?? null,
      request: e.request,
      reported: e.reported,
      checkedAt: e.checkedAt,
      reason: e.reason ?? null,
    };
    await tx
      .insert(libraryKeys)
      .values({ keyId: e.keyId, ...v })
      .onConflictDoUpdate({ target: libraryKeys.keyId, set: v });
  }
  if (change.meta !== undefined) {
    const set: Partial<typeof meta.$inferInsert> = {};
    const m = change.meta;
    if ("head" in m) {
      set.headSeq = m.head?.seq ?? null;
      set.headId = m.head?.id ?? null;
    }
    if ("tightenOnly" in m) set.tightenOnly = m.tightenOnly ?? null;
    if (m.registrationPos !== undefined) set.registrationPos = m.registrationPos;
    if ("rebuild" in m) set.rebuild = m.rebuild ?? null;
    await tx
      .insert(meta)
      .values({ id: 1, ...set })
      .onConflictDoUpdate({ target: meta.id, set: Object.keys(set).length ? set : { id: 1 } });
  }
  for (const [strategy, next] of Object.entries(change.nonces ?? {})) {
    await tx
      .insert(nonces)
      .values({ strategy, next })
      .onConflictDoUpdate({ target: nonces.strategy, set: { next } });
  }
  for (const used of change.requests ?? []) await tx.insert(requestIds).values(used);
  for (const [strategy, entry] of Object.entries(change.registry ?? {})) {
    // A disable keeps the manifest and the trade key: its orders are still queried with it.
    const set =
      entry === null
        ? { publicKey: null }
        : {
            publicKey: entry.publicKey,
            manifest: entry.manifest,
            env: entry.env,
            tradeKey: entry.tradeKey,
            uid: entry.uid,
          };
    await tx
      .insert(registry)
      .values({ strategy, ...set })
      .onConflictDoUpdate({ target: registry.strategy, set });
  }
  for (const row of change.items ?? []) {
    await tx
      .insert(items)
      .values(row)
      .onConflictDoUpdate({
        target: items.pos,
        set: { state: row.state, context: row.context, order: row.order, updatedAt: new Date() },
      });
  }
  for (const r of change.receipts ?? []) {
    await tx
      .insert(outbox)
      .values({ seq: r.body.seq, id: r.id, body: r.body, signature: r.signature });
  }
}
