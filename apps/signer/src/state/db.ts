// The signer's own database (state/schema.ts). It is on the order path: every write that must
// land before the venue is called is one transaction here, and a failure stops the signer
// instead of falling back to memory or a file.
import { asc, eq, inArray, lt } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { ChainHead } from "../chain.ts";
import type { Limits } from "../rules.ts";
import type { Manifest, Tunable } from "../contracts.ts";
import type { Sealed } from "../codec.ts";
import type { Env, ReceiptBody } from "../types.ts";
import {
  appliedBindings,
  bindings,
  items,
  libraryKeys,
  meta,
  nonces,
  outbox,
  registry,
  requestIds,
  tunedLimits,
  vaultKeys,
  vaultUsed,
} from "./schema.ts";

/** Node-postgres in production, PGlite in the unit tests: the same SQL either way. */
export type StateDatabase = PgDatabase<PgQueryResultHKT>;

export const MIGRATIONS = new URL("../../drizzle-signer", import.meta.url).pathname;

export interface Rebuild {
  waiting: string[];
  placing: string[];
}

export interface Meta {
  head: ChainHead | null;
  tightenOnly: string | null;
  registrationPos: number;
  rebuild: Rebuild | null;
  /** The last limit change settled (#72); 0 for none, as after this database is lost. */
  limitPos: number;
}

/** A limit a human set by a limit change, for one live version (#72; tuned_limits). */
export interface TunedRow {
  strategy: string;
  limit: Tunable;
  /** The hash of the approved manifest it belongs to. */
  manifest: string;
  value: string;
  setBy: "console" | "passkey";
  request: string;
  setAt: Date;
}

export type RegistryEntry = {
  publicKey: string;
  subaccount: string;
  limits?: Limits | null;
  /** The approved manifest, for a strategy registered by version 2; its limits are `limits`. */
  manifest?: Manifest | null;
  /** The environment its enable chose; absent from one registered before 2026-12-12 (demo). */
  env?: Env;
} | null;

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
  /** Trade keys stored and requests marked used, with the receipt that says so. */
  vault?: { put?: VaultPut[]; used?: { request: string; expiresAt: string }[] };
  /** Key library entries stored or removed, committed with their request marked used. */
  library?: LibraryEntry[];
  /** Bindings made or ended, with the receipts that say so. */
  bindings?: BindingRow[];
  /** Strategies whose tuned limits are dropped (a new enable or a disable), before `tuned`. */
  untune?: string[];
  /** Tuned limits set, each replacing the strategy's row for that limit. */
  tuned?: TunedRow[];
}

/**
 * Which library key fills a trade slot. One whose `endedAt` is set no longer does, and its row
 * stays: the slot never falls back to a key stored by key request version 2.
 */
export interface BindingRow {
  strategy: string;
  slot: string;
  keyId: string;
  /** The binding's id, which its receipts and its unbind's name. */
  request: string;
  boundAt: Date;
  endedAt: Date | null;
  /** The unbind receipt's detail, once it ended. */
  ended: string | null;
  /** The key replaced while its orders were out, until the slot has none (bindings.ts). */
  besideKey?: string | null;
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

/** A sealed trade key ready to store: its request is marked used in the same transaction. */
export interface VaultPut {
  subaccount: string;
  entry: VaultEntry;
  expiresAt: string;
  now: Date;
}

export interface Loaded {
  meta: Meta;
  nonces: Record<string, number>;
  requests: UsedRequest[];
  registry: Record<string, RegistryEntry>;
  /** The manifest last approved for each strategy, kept after a disable. */
  approved: Record<string, Manifest>;
  items: ItemRow[];
  outbox: Sealed<ReceiptBody>[];
  tuned: TunedRow[];
}

export interface VaultEntry {
  iv: string;
  ct: string;
  fingerprint: string;
  request: string;
  storedAt: string;
}

export class StateDb {
  readonly db: StateDatabase;

  constructor(db: StateDatabase) {
    this.db = db;
  }

  /** Whether nothing was ever written: no state and no key. */
  async empty(): Promise<boolean> {
    const m = await this.db.select({ id: meta.id }).from(meta).limit(1);
    const k = await this.db.select({ s: vaultKeys.subaccount }).from(vaultKeys).limit(1);
    return m.length === 0 && k.length === 0;
  }

  async load(): Promise<Loaded | null> {
    const [m] = await this.db.select().from(meta).limit(1);
    if (m === undefined) return null;
    const n = await this.db.select().from(nonces);
    const q = await this.db.select().from(requestIds);
    const r = await this.db.select().from(registry);
    const i = await this.db.select().from(items).orderBy(asc(items.pos));
    const o = await this.db.select().from(outbox).orderBy(asc(outbox.seq));
    const t = await this.db.select().from(tunedLimits);
    return {
      meta: {
        head: m.headSeq === null || m.headId === null ? null : { seq: m.headSeq, id: m.headId },
        tightenOnly: m.tightenOnly,
        registrationPos: m.registrationPos,
        rebuild: (m.rebuild as Rebuild | null) ?? null,
        limitPos: m.limitPos,
      },
      nonces: Object.fromEntries(n.map((x) => [x.strategy, x.next])),
      requests: q.map((x) => ({ strategy: x.strategy, requestId: x.requestId, item: x.item })),
      registry: Object.fromEntries(
        r.map((x) => [
          x.strategy,
          x.publicKey === null || x.subaccount === null
            ? null
            : {
                publicKey: x.publicKey,
                subaccount: x.subaccount,
                limits: (x.limits as Limits | null) ?? null,
                manifest: (x.manifest as Manifest | null) ?? null,
                ...(x.env === "demo" || x.env === "live" ? { env: x.env as Env } : {}),
              },
        ]),
      ),
      approved: Object.fromEntries(
        r.filter((x) => x.manifest !== null).map((x) => [x.strategy, x.manifest as Manifest]),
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
      tuned: t.map((x) => ({
        strategy: x.strategy,
        limit: x.limit as Tunable,
        manifest: x.manifest,
        value: x.value,
        setBy: x.setBy === "passkey" ? "passkey" : "console",
        request: x.request,
        setAt: x.setAt,
      })),
    };
  }

  /** The manifest last approved for each strategy, as `load` reads it, and nothing else. */
  async approved(): Promise<Record<string, Manifest>> {
    const r = await this.db
      .select({ strategy: registry.strategy, manifest: registry.manifest })
      .from(registry);
    return Object.fromEntries(
      r.filter((x) => x.manifest !== null).map((x) => [x.strategy, x.manifest as Manifest]),
    );
  }

  async commit(change: Change): Promise<void> {
    await this.db.transaction((tx) => write(tx, change));
  }

  /** The receipt is in the item store now. */
  async delivered(seq: number): Promise<void> {
    await this.db.delete(outbox).where(eq(outbox.seq, seq));
  }

  async vaultEntries(): Promise<Record<string, VaultEntry>> {
    const rows = await this.db.select().from(vaultKeys);
    return Object.fromEntries(
      rows.map((r) => [
        r.subaccount,
        {
          iv: r.iv,
          ct: r.ct,
          fingerprint: r.fingerprint,
          request: r.request,
          storedAt: r.storedAt.toISOString(),
        },
      ]),
    );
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

  /** Whether this signer ever applied the binding with this id. */
  async bindingApplied(request: string): Promise<boolean> {
    const rows = await this.db
      .select()
      .from(appliedBindings)
      .where(eq(appliedBindings.request, request));
    return rows.length > 0;
  }

  /** Every binding, ended ones included. */
  async bindings(): Promise<BindingRow[]> {
    const rows = await this.db.select().from(bindings).orderBy(asc(bindings.boundAt));
    return rows.map((r) => ({
      strategy: r.strategy,
      slot: r.slot,
      keyId: r.keyId,
      request: r.request,
      boundAt: r.boundAt,
      endedAt: r.endedAt,
      ended: r.ended,
      besideKey: r.besideKey,
    }));
  }

  async vaultUsed(request: string): Promise<boolean> {
    const rows = await this.db
      .select({ r: vaultUsed.request })
      .from(vaultUsed)
      .where(eq(vaultUsed.request, request));
    return rows.length > 0;
  }

  async vaultMarkUsed(request: string, expiresAt: string): Promise<void> {
    await this.commit({ vault: { used: [{ request, expiresAt }] } });
  }

  /** Stores a sealed key and marks its request used, dropping used marks that have expired. */
  async vaultPut(put: VaultPut): Promise<void> {
    await this.commit({ vault: { put: [put] } });
  }

  /** The one-time import of state.json and vault.json, in one transaction. */
  async importLegacy(
    change: Change,
    keys: Record<string, VaultEntry>,
    used: Record<string, string>,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await write(tx, change);
      for (const [subaccount, e] of Object.entries(keys)) {
        await tx.insert(vaultKeys).values({ subaccount, ...e, storedAt: new Date(e.storedAt) });
      }
      for (const [request, expires] of Object.entries(used)) {
        await tx.insert(vaultUsed).values({ request, expiresAt: new Date(expires) });
      }
    });
  }
}

async function write(tx: StateDatabase, change: Change): Promise<void> {
  for (const { request, expiresAt } of change.vault?.used ?? []) {
    await tx
      .insert(vaultUsed)
      .values({ request, expiresAt: new Date(expiresAt) })
      .onConflictDoNothing();
  }
  for (const { subaccount, entry, expiresAt, now } of change.vault?.put ?? []) {
    await tx.delete(vaultUsed).where(lt(vaultUsed.expiresAt, now));
    await tx
      .insert(vaultUsed)
      .values({ request: entry.request, expiresAt: new Date(expiresAt) })
      .onConflictDoNothing();
    const v = { ...entry, storedAt: new Date(entry.storedAt) };
    await tx
      .insert(vaultKeys)
      .values({ subaccount, ...v })
      .onConflictDoUpdate({ target: vaultKeys.subaccount, set: v });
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
  // Ended first: a key moved from one slot to another is never in two at once.
  const ordered = [...(change.bindings ?? [])].sort(
    (a, b) => Number(a.endedAt === null) - Number(b.endedAt === null),
  );
  for (const request of new Set(ordered.filter((b) => b.endedAt === null).map((b) => b.request))) {
    const at = ordered.find((b) => b.request === request)?.boundAt ?? new Date();
    await tx.insert(appliedBindings).values({ request, appliedAt: at }).onConflictDoNothing();
  }
  for (const b of ordered) {
    const v = {
      keyId: b.keyId,
      request: b.request,
      boundAt: b.boundAt,
      endedAt: b.endedAt,
      ended: b.ended,
      besideKey: b.besideKey ?? null,
    };
    await tx
      .insert(bindings)
      .values({ strategy: b.strategy, slot: b.slot, ...v })
      .onConflictDoUpdate({ target: [bindings.strategy, bindings.slot], set: v });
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
    if (m.limitPos !== undefined) set.limitPos = m.limitPos;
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
    const v = {
      publicKey: entry?.publicKey ?? null,
      subaccount: entry?.subaccount ?? null,
      limits: entry?.limits ?? null,
      env: entry?.env ?? null,
    };
    // A disable keeps the manifest: it stays the one a new version must name as `previous`.
    const set = entry === null ? v : { ...v, manifest: entry.manifest ?? null };
    await tx
      .insert(registry)
      .values({ strategy, ...v, manifest: entry?.manifest ?? null })
      .onConflictDoUpdate({ target: registry.strategy, set });
  }
  if ((change.untune ?? []).length > 0) {
    await tx.delete(tunedLimits).where(inArray(tunedLimits.strategy, change.untune ?? []));
  }
  for (const row of change.tuned ?? []) {
    const { manifest, value, setBy, request, setAt } = row;
    await tx
      .insert(tunedLimits)
      .values(row)
      .onConflictDoUpdate({
        target: [tunedLimits.strategy, tunedLimits.limit],
        set: { manifest, value, setBy, request, setAt },
      });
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
