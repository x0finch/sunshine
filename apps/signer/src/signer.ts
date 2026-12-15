// The signer's loop: copy each record from the item store into its own database, check it, run
// it through the order machine, act at the venue and write receipts. Every transition is one
// transaction in that database, with the receipts it seals; they reach the item store right
// after. Crash-only: any failure ends the process, and a restart resumes from the database.
import type { KeyObject } from "node:crypto";
import { createPublicKey } from "node:crypto";
import { transition } from "xstate";
import type { SnapshotFrom } from "xstate";
import { ChainBroken, verifyChain } from "./chain.ts";
import type { ChainHead } from "./chain.ts";
import { checkItem, compareDecimal } from "./checks.ts";
import type { Parent } from "./checks.ts";
import { GENESIS, clientOrderId, publicKeyFromHex, seal } from "./codec.ts";
import type { Sealed } from "./codec.ts";
import { HOLD, HoldClock, tapped } from "./hold.ts";
import { orderMachine } from "./order.ts";
import type { NoticeKind, OrderEvent, ReceiptStatus } from "./order.ts";
import { verifyApproval } from "./passkey.ts";
import type { PasskeyConfig } from "./passkey.ts";
import type {
  Alerts,
  ItemStore,
  OrderRef,
  QueryResult,
  StoredApproval,
  StoredItem,
  Venue,
} from "./ports.ts";
import { manifestHash, subaccountUidProblem } from "./contracts.ts";
import type { Manifest } from "./contracts.ts";
import { checkRegistration, registrationMachine } from "./registration.ts";
import type { Decision, RegistrationEvent } from "./registration.ts";
import { isItem } from "./schema.ts";
import { shortCode } from "./shortcode.ts";
import type {
  Change,
  ItemRow,
  Rebuild,
  RegistryEntry,
  StateDb,
  TradeKeyUse,
  UsedRequest,
} from "./state/db.ts";
import type { Bot, Tap } from "./telegram.ts";
import type { DecisionFields, DecisionStatus, Env, ItemBody, Order, ReceiptBody } from "./types.ts";
import * as zh from "./zh.ts";

type Snapshot = SnapshotFrom<typeof orderMachine>;

/** One record copied from the item store, and the machine that moves it. */
interface Tracked {
  pos: number;
  /** The record's id if it is a well-formed one; null otherwise. */
  id: string | null;
  record: unknown;
  /** The first record with an id speaks for it: only it gets receipts and approvals. */
  canonical: boolean;
  /** Set once the item's own checks passed. */
  item: Sealed<ItemBody> | null;
  state: Snapshot;
  /** The order this item puts at the venue; null for a cancel. */
  order: Order | null;
}

interface Memory {
  head: ChainHead | null;
  nonces: Record<string, number>;
  tightenOnly: string | null;
  registry: Record<string, RegistryEntry>;
  /** The trade key of each strategy's last enable, live or taken off. */
  tradeKeys: Record<string, TradeKeyUse>;
  registrationPos: number;
}

export interface StrategyConfig {
  publicKey: KeyObject;
  /** The environment the human enabled it for. */
  env: Env;
}

/** The trade keys as the signer uses them (trade-keys.ts). */
export interface Keys {
  /** Why an enable may not use this trade key, or null; asks the venue. */
  enableRefusal(strategy: string, keyId: string, uid: string, env: Env): Promise<string | null>;
  /** The enable applied: the key places the strategy's orders. */
  use(strategy: string, keyId: string, env: Env): Promise<void>;
  /** Taken off: the key only queries and cancels what it placed. */
  takeOff(strategy: string, keyId: string): Promise<void>;
}

export interface SignerDeps {
  store: ItemStore;
  venue: Venue;
  db: StateDb;
  alerts: Alerts;
  receiptKey: KeyObject;
  passkey: PasskeyConfig | null;
  now: () => Date;
  /** The signer's own bot; without it nothing is sent and no tap is read. */
  telegram?: Bot | null;
  /** How long an approved item waits before it is placed (`approval_hold_seconds`). */
  holdMs?: number;
  /** Ids held by someone else reading the same bot (resumes): their taps are not ours. */
  heldElsewhere?: (id: string) => boolean;
  /** The trade keys; without them every enable is refused. */
  keys?: Keys | null;
  /** The console's base URL (`CONSOLE_URL`): the pending-order message links to its approval page. */
  consoleUrl?: string | null;
}

export const DEFAULT_HOLD_MS = 10_000;

/** A verified registration as the signer holds it; `body` is null when it did not verify. */
interface Registration {
  pos: number;
  id: string;
  body: Decision | null;
  /** The strategy an unverified registration names, when it is a strategy's name at all. */
  claimed: string | null;
  state: SnapshotFrom<typeof registrationMachine>;
}

// An order's final states are named by the receipt that ends it (contracts/receipt_statuses.json
// `final`), so the machine is the one list of them.
const FINAL: ReadonlySet<string> = new Set(
  Object.entries(orderMachine.config.states ?? {})
    .filter(([, s]) => s.type === "final")
    .map(([name]) => name),
);

/** Larger records are kept only as their size: a flood of them cannot fill the database. */
export const MAX_RECORD_BYTES = 16 * 1024;
/** After this many queries in a row the venue did not answer, a human is told about the order. */
export const QUERY_FAILURES_TOLD = 3;
/**
 * How long the venue must keep saying it has no such order before an order it once held is
 * ended. One answer is not enough: an order just placed may not be seen yet. An order the venue
 * does not hold cannot fill, so it ends with what it filled, and a human is told.
 */
export const ABSENT_ENDS_MS = 5 * 60_000;

const isoSeconds = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

const emptyMemory = (): Memory => ({
  head: null,
  nonces: {},
  tightenOnly: null,
  registry: {},
  tradeKeys: {},
  registrationPos: 0,
});

export class Signer {
  private state: Memory = emptyMemory();
  private readonly rows = new Map<number, Tracked>();
  private readonly byId = new Map<string, Tracked>();
  private itemPos = 0;
  private approvalPos = 0;
  /** The item that used each request id, by strategy and request id; as committed. */
  private readonly requests = new Map<string, string>();
  /** When each item's and registration's hold ends. */
  private readonly holds = new HoldClock(
    () => this.deps.now().getTime(),
    () => this.holdMs,
  );
  /** A verified registration in its hold; at most one, since they apply in order. */
  private heldRegistration: Registration | null = null;
  /** Approvals that arrived for an item not checked yet: applied once it waits for one. */
  private readonly early = new Map<string, StoredApproval>();
  /** Queries in a row the venue did not answer, by item id. */
  private readonly queryFailures = new Map<string, number>();
  /** Orders of an offline strategy this process asked the venue to cancel. */
  private readonly canceledOffline = new Set<string>();
  /** Since when the venue has said, answer after answer, that it has no such order. */
  private readonly absentSince = new Map<string, number>();
  /** Set when the receipt chain does not match: the signer then acts on nothing. */
  halted: string | null = null;

  private readonly deps: SignerDeps;

  constructor(deps: SignerDeps) {
    this.deps = deps;
  }

  /**
   * The one way out of tighten-only: a resume the human approved, for the reason it was shown.
   * A halted signer stays halted. Orders tighten-only withheld stay as they ended.
   */
  async leaveTightenOnly(seen: string): Promise<string | null> {
    if (this.halted !== null) return `the signer is halted (${this.halted})`;
    if (this.state.tightenOnly === null) return "the signer is not in tighten-only";
    if (this.state.tightenOnly !== seen)
      return `tighten-only is now for: ${this.state.tightenOnly}`;
    await this.save({ meta: { tightenOnly: null } });
    this.deps.alerts.alert(`signer resumed from tighten-only (${seen})`);
    return null;
  }

  get tightenOnly(): string | null {
    return this.state.tightenOnly;
  }

  statusOf(itemId: string): unknown {
    return this.byId.get(itemId)?.state.value;
  }

  async start(): Promise<void> {
    const { store, db, alerts, receiptKey } = this.deps;
    const loaded = await db.load();
    let rebuild: Rebuild | null = null;
    let lost = false;
    if (loaded === null) {
      rebuild = { waiting: [], placing: [] };
      if ((await store.receipts()).length > 0) {
        lost = true;
        rebuild.lost = true;
        this.state.tightenOnly = "local storage was lost";
        alerts.alert("signer local storage was lost: tighten-only until a human resumes");
      }
    } else {
      const { meta } = loaded;
      this.state = {
        head: meta.head,
        nonces: loaded.nonces,
        tightenOnly: meta.tightenOnly,
        registry: loaded.registry,
        tradeKeys: loaded.tradeKeys,
        registrationPos: meta.registrationPos,
      };
      rebuild = meta.rebuild;
      lost = rebuild?.lost === true;
      for (const r of loaded.requests) this.requests.set(requestKey(r), r.item);
      if (rebuild === null) for (const row of loaded.items) this.load(row);
    }
    let receipts: Sealed<ReceiptBody>[];
    try {
      receipts = await this.deliverPending(loaded?.outbox ?? []);
      this.state.head = verifyChain(receipts, createPublicKey(receiptKey), this.state.head);
    } catch (error) {
      if (!(error instanceof ChainBroken)) throw error;
      // No resume ends a halt. A human stops the signer so it places nothing, then repairs
      // what the message names with a database owner's connection: the item store's receipts
      // put back so the chain verifies up to the remembered head, or, if the signer's own
      // database is the one that is wrong, that database emptied. A start on an empty one
      // rebuilds from the receipts and is tighten-only, which a passkey resume ends.
      this.halted = error.message;
      await this.save({
        meta: { ...this.metaOf(), tightenOnly: `receipt chain broken: ${error.message}` },
      });
      alerts.alert(`receipt chain broken, signer halted: ${error.message}`);
      for (const t of this.rows.values()) {
        if (t.state.matches("holding")) this.notice(t, "notPlaced", "signer halted");
      }
      return;
    }
    // A rebuild is stored until it commits: a crash before then starts it again, not from an
    // empty database that would take every item for new.
    await this.save({ meta: { ...this.metaOf(), ...(loaded === null ? { rebuild } : {}) } });
    // Before any record is checked: an enable in its hold makes its strategy's records wait.
    await this.registrations();
    if (rebuild !== null) await this.rebuild(receipts, rebuild, lost);
    else await this.resume();
  }

  private metaOf() {
    const { head, tightenOnly, registrationPos } = this.state;
    return { head, tightenOnly, registrationPos };
  }

  /**
   * Receipts sealed before a crash may not have reached the item store: append each one that
   * continues its chain there. One that would not is a chain that changed under the signer.
   */
  private async deliverPending(pending: Sealed<ReceiptBody>[]): Promise<Sealed<ReceiptBody>[]> {
    const receipts = await this.deps.store.receipts();
    for (const r of pending) {
      const seq = r.body.seq;
      const there = receipts.find((x) => x.body.seq === seq);
      if (there === undefined) {
        if (receipts.length !== seq) {
          throw new ChainBroken(`receipt ${seq}: the item store's chain does not end before it`);
        }
        await this.deps.store.appendReceipt(r);
        receipts.push(r);
      } else if (there.id !== r.id) {
        throw new ChainBroken(`receipt ${seq}: differs from the one sealed here`);
      }
      await this.deps.db.delivered(seq);
    }
    return receipts;
  }

  /** A row of the signer's own database, back in memory. */
  private load(row: ItemRow): void {
    const t = this.adopt(row.pos, row.id, row.record);
    t.state = orderMachine.resolveState({
      value: row.state as Snapshot["value"],
      context: row.context as Snapshot["context"],
    });
    if (t.canonical && isItem(row.record) && !t.state.matches("received")) {
      t.item = row.record;
      t.order = (row.order as Order | null) ?? this.effectiveOrder(t.item);
    }
  }

  /** Picks up where the last process stopped, from the signer's own rows. */
  private async resume(): Promise<void> {
    for (const t of [...this.rows.values()]) {
      if (t.state.matches("received")) {
        await this.check(t);
      } else if (t.state.matches("holding")) {
        this.hold(t, true);
      } else if (t.state.matches({ atVenue: "sending" }) && t.order === null) {
        // A cancel: sending it again is harmless.
        await this.place(t);
      } else if (t.state.matches({ atVenue: "sending" })) {
        // Marked before the venue was called: the order may exist. Ask; never resend blind.
        t.state = orderMachine.resolveState({
          value: { atVenue: "uncertain" },
          context: t.state.context,
        });
        await this.query(t);
      } else if (
        t.state.matches({ atVenue: "uncertain" }) ||
        t.state.matches({ atVenue: "working" })
      ) {
        await this.query(t);
      }
    }
  }

  /**
   * Rebuild every item's state from its last receipt: on the first start with an empty
   * database, or after the signer's own database was lost (then tighten-only).
   */
  private async rebuild(receipts: Sealed<ReceiptBody>[], rb: Rebuild, lost: boolean) {
    const last = new Map<string, ReceiptBody>();
    for (const r of receipts) if (r.body.item !== undefined) last.set(r.body.item, r.body);
    const nonces: Record<string, number> = {};
    const requests = new Map<string, UsedRequest>();
    const unchecked: Tracked[] = [];
    const resume: { t: Tracked; place: boolean }[] = [];
    for (const s of await this.deps.store.itemsAfter(0)) {
      const t = this.arrive(s);
      const receipt = t.canonical && t.id !== null ? last.get(t.id) : undefined;
      if (!t.canonical || !isItem(t.record)) {
        if (receipt === undefined) unchecked.push(t);
        else this.resolve(t, receipt.status);
        continue;
      }
      const item = t.record;
      const strategy = item.body.strategy;
      if (lost) {
        const n = nonces[strategy] ?? this.state.nonces[strategy] ?? 0;
        nonces[strategy] = Math.max(n, item.body.nonce + 1);
      }
      // An item handled before is not checked again: its request id stays used. As with the
      // nonces, a record whose signature is not verified here can only tighten.
      const used = usedRequest(item);
      const handled = receipt !== undefined || rb.waiting.includes(item.id);
      if (handled && used !== null && this.unused(used) && !requests.has(requestKey(used))) {
        requests.set(requestKey(used), used);
      }
      t.item = item;
      t.order = this.effectiveOrder(item);
      if (receipt === undefined) {
        if (rb.waiting.includes(item.id)) this.resolve(t, "awaitingApproval");
        else {
          t.item = null;
          t.order = null;
          unchecked.push(t);
        }
        continue;
      }
      const filled = receipt.fill?.size ?? "0";
      const avgPrice = receipt.fill?.avg_price ?? null;
      if (FINAL.has(receipt.status)) {
        this.resolve(t, receipt.status, filled, avgPrice);
      } else if (receipt.status === "accepted" && item.body.action.kind === "cancel") {
        // A cancel is accepted without a hold and has no order of its own to ask about:
        // sending it again is harmless, as when the process restarts.
        this.resolve(t, { atVenue: "sending" });
        resume.push({ t, place: true });
      } else if (receipt.status === "accepted") {
        // With its database lost the signer cannot know whether it called the venue: ask.
        // Otherwise it was approved and not yet placed: its hold starts again.
        const placing = lost || rb.placing.includes(item.id);
        if (placing) {
          this.resolve(t, { atVenue: "uncertain" }, filled, avgPrice, 1);
          resume.push({ t, place: false });
        } else {
          this.resolve(t, "holding", filled, avgPrice);
          resume.push({ t, place: true });
        }
      } else {
        this.resolve(t, { atVenue: "working" }, filled, avgPrice, 1);
        resume.push({ t, place: false });
      }
    }
    await this.save({
      items: [...this.rows.values()].map(rowOf),
      nonces,
      requests: [...requests.values()],
      meta: { rebuild: null },
    });
    for (const t of unchecked) await this.check(t);
    for (const { t, place } of resume) {
      if (place && t.state.matches("holding")) this.hold(t, true);
      else if (place) await this.place(t);
      else await this.query(t);
    }
  }

  private resolve(
    t: Tracked,
    value: string | Record<string, string>,
    filled = "0",
    avgPrice: string | null = null,
    attempts = 0,
  ): void {
    t.state = orderMachine.resolveState({
      value,
      context: { item: t.id ?? "", venueOrderId: null, filled, avgPrice, attempts },
    });
  }

  /** Takes a record into memory as it came, in `received`. */
  private arrive(s: StoredItem): Tracked {
    const raw = s.record as { id?: unknown };
    const id = typeof raw.id === "string" && /^[0-9a-f]{64}$/.test(raw.id) ? raw.id : null;
    const size = Buffer.byteLength(JSON.stringify(s.record) ?? "");
    const record = size > MAX_RECORD_BYTES ? { oversize: size } : s.record;
    const t = this.adopt(s.pos, id, record);
    this.resolve(t, "received");
    return t;
  }

  private adopt(pos: number, id: string | null, record: unknown): Tracked {
    const canonical = id !== null && !this.byId.has(id);
    const t: Tracked = {
      pos,
      id,
      record,
      canonical,
      item: null,
      state: orderMachine.resolveState({
        value: "received",
        context: { item: id ?? "", venueOrderId: null, filled: "0", avgPrice: null, attempts: 0 },
      }),
      order: null,
    };
    this.rows.set(pos, t);
    if (canonical && id !== null) this.byId.set(id, t);
    this.itemPos = Math.max(this.itemPos, pos);
    return t;
  }

  private effectiveOrder(item: Sealed<ItemBody>): Order | null {
    const a = item.body.action;
    if (a.kind === "open" || a.kind === "close") return a.order;
    if (a.kind === "cancel") return null;
    const parent = this.byId.get(a.parent)?.order;
    if (parent === undefined || parent === null) return null;
    return { ...parent, price: a.price };
  }

  private parent(id: string): Parent | undefined {
    const t = this.byId.get(id);
    if (t === undefined || t.item === null || t.order === null) return undefined;
    const s = t.state;
    return {
      strategy: t.item.body.strategy,
      approved: !(["received", "awaitingApproval", "rejected", "expired", "voided"] as const).some(
        (v) => s.matches(v),
      ),
      live: s.matches({ atVenue: "working" }),
      waiting: s.matches("awaitingApproval") || s.matches("holding"),
    };
  }

  /** The action at the start of a reprice chain: the item itself unless it is a reprice. */
  private root(t: Tracked): ItemBody["action"] | null {
    for (let c: Tracked | undefined = t; c?.item;) {
      const a: ItemBody["action"] = c.item.body.action;
      if (a.kind !== "reprice") return a;
      c = this.byId.get(a.parent);
    }
    return null;
  }

  /** Whether the item reduces a position: a close, or a reprice of one. */
  private reduces(t: Tracked): boolean {
    return this.root(t)?.kind === "close";
  }

  /**
   * Why a close, or a reprice of one, would trade more than the position the venue holds, or
   * null. It must trade against that position (a buy reduces a short, a sell a long), and what
   * it and the strategy's other approved closes on the instrument may still fill must not pass
   * it. The venue's own figure, never the signer's: whatever happened there (a close by hand, a
   * liquidation, a position the strategy took over) the floor holds. Asked again before placing.
   */
  private async overVenue(t: Tracked): Promise<string | null> {
    const item = t.item;
    if (item === null || t.order === null || !this.reduces(t)) return null;
    const { strategy } = item.body;
    const { instrument, side } = t.order;
    const held = await this.deps.venue.position({ strategy, instrument });
    if (held === null) return `the venue did not say its position in ${instrument}`;
    const short = held.startsWith("-");
    const size = short ? held.slice(1) : held;
    if (compareDecimal(size, "0") === 0 || short !== (side === "buy")) {
      return `a close must reduce a position: the venue holds ${held} in ${instrument}`;
    }
    const action = item.body.action;
    const replaced = action.kind === "reprice" ? action.parent : null;
    let working = this.mayFill(t);
    for (const c of this.byId.values()) {
      if (c === t || c.id === replaced || c.item?.body.strategy !== strategy) continue;
      if (c.order?.instrument !== instrument || !this.reduces(c)) continue;
      if (!(["holding", "atVenue"] as const).some((v) => c.state.matches(v))) continue;
      working = add(working, this.mayFill(c));
    }
    if (compareDecimal(working, size) <= 0) return null;
    return `closes of ${working} would pass the ${size} the venue holds in ${instrument}`;
  }

  /** What an order may still fill; a reprice not yet placed takes over its parent's. */
  private mayFill(t: Tracked): string {
    const action = t.item?.body.action;
    const source =
      action?.kind === "reprice" && !t.state.matches("atVenue") ? this.byId.get(action.parent) : t;
    if (source?.order == null) return "0";
    const filled = source.state.context.filled;
    return subtract(source.order.size, minimum(filled, source.order.size));
  }

  private ref(t: Tracked): OrderRef {
    if (t.order === null || t.item === null) throw new Error("a cancel has no order of its own");
    return {
      clOrdId: clientOrderId(t.item.id),
      strategy: t.item.body.strategy,
      instrument: t.order.instrument,
    };
  }

  private byItem(id: string): Tracked {
    const t = this.byId.get(id);
    if (t === undefined) throw new Error(`item ${id} is not tracked`);
    return t;
  }

  /** A registered strategy's item key and environment, from a human's latest enable. */
  registration(name: string): StrategyConfig | undefined {
    const r = Object.hasOwn(this.state.registry, name) ? this.state.registry[name] : null;
    return r == null ? undefined : { publicKey: publicKeyFromHex(r.publicKey), env: r.env };
  }

  /** Whether the strategy is registered at the signer and not taken off. */
  live(strategy: string): boolean {
    return this.registration(strategy) !== undefined;
  }

  /** The trade key of each strategy's last enable, and whether it is enabled now. */
  tradeKeyUses(): Map<string, TradeKeyUse & { enabled: boolean }> {
    const out = new Map<string, TradeKeyUse & { enabled: boolean }>();
    for (const [name, use] of Object.entries(this.state.tradeKeys)) {
      out.set(name, { ...use, enabled: this.live(name) });
    }
    return out;
  }

  /** The approved manifest of a live strategy, or null. */
  manifest(name: string): Manifest | null {
    return this.state.registry[name]?.manifest ?? null;
  }

  /**
   * Why a verified registration may not apply, or null. A disable must name the live manifest.
   * An enable keeps the environment the strategy is live for (a move is a disable, then an
   * enable), a subaccount uid no other enabled strategy trades in, and a trade key the venue
   * still allows for that uid (asked now).
   */
  private async sequenceRefusal(d: Decision): Promise<string | null> {
    if (d.action === "disable") {
      const live = this.manifest(d.strategy);
      const liveHash = live === null ? null : manifestHash(live);
      return liveHash === d.manifestHash ? null : "names a manifest that is not the live one";
    }
    const now = this.state.registry[d.strategy];
    if (now != null && now.env !== d.env) {
      return `${d.strategy} is live for ${now.env}: take it off before enabling it for ${d.env}`;
    }
    const held: Record<string, string> = {};
    for (const [name, r] of Object.entries(this.state.registry)) if (r != null) held[name] = r.uid;
    const uid = subaccountUidProblem({ strategy: d.strategy, subaccount_uid: d.uid }, held);
    if (uid !== null) return uid;
    const keys = this.deps.keys;
    if (keys == null) return "the signer holds no trade keys";
    return keys.enableRefusal(d.strategy, d.tradeKey, d.uid, d.env);
  }

  /**
   * A human's registrations, in order. One that verifies is held like an approved item: nothing
   * is applied until its hold ends or place now is tapped, and undo drops it. The cursor stays
   * before a held one, so a restart verifies it again and holds it in full; registration ids are
   * unique in the item store, so once the cursor passes one it can never be applied.
   */
  private async registrations(): Promise<void> {
    const held = this.heldRegistration;
    if (held !== null) {
      if (!this.holds.ended(held.id)) return;
      await this.releaseRegistration(held);
    }
    for (const r of await this.deps.store.registrationsAfter(this.state.registrationPos)) {
      const verified = await checkRegistration(r, this.deps.passkey, this.deps.now());
      const out = verified.ok ? await this.sequenceRefusal(verified.decision) : null;
      const check = out === null ? verified : { ok: false as const, reason: out };
      const reg: Registration = {
        pos: r.pos,
        id: r.id,
        body: check.ok ? check.decision : null,
        claimed: claimedStrategy(r.body),
        state: registrationMachine.resolveState({ value: "received" }),
      };
      await this.stepRegistration(
        reg,
        check.ok ? { type: "VERIFIED" } : { type: "REFUSED", reason: check.reason },
      );
      if (this.heldRegistration === null) continue;
      if (!this.holds.ended(reg.id)) return;
      await this.releaseRegistration(reg);
    }
  }

  /** Whether a registration of `strategy` is stored and not yet applied: held, or behind one. */
  async registering(strategy: string): Promise<boolean> {
    if (this.heldRegistration?.body?.strategy === strategy) return true;
    const pending = await this.deps.store.registrationsAfter(this.state.registrationPos);
    return pending.some((r) => (r.body as { strategy?: unknown } | null)?.strategy === strategy);
  }

  /**
   * The hold ended or place now was tapped: applied unless expired, or unless what it was
   * checked against changed during the hold (its trade key removed or refused by the venue, an
   * order placed with the strategy's last key), which the checks are asked again for.
   */
  private async releaseRegistration(reg: Registration): Promise<void> {
    const expired = Date.parse(reg.body?.expiresAt ?? "") <= this.deps.now().getTime();
    if (expired) return this.stepRegistration(reg, { type: "EXPIRE" });
    const why = reg.body === null ? null : await this.sequenceRefusal(reg.body);
    await this.stepRegistration(
      reg,
      why === null ? { type: "RELEASE" } : { type: "DECLINE", reason: why },
    );
  }

  /** One transition of the registration machine, then its effects, in order. */
  private async stepRegistration(reg: Registration, event: RegistrationEvent): Promise<void> {
    const [next, actions] = transition(registrationMachine, reg.state, event);
    reg.state = next;
    const inHold = next.matches(HOLD);
    this.heldRegistration = inHold ? reg : null;
    this.holds.follow(reg.id, inHold);
    const d = reg.body;
    const outcome =
      d === null
        ? ""
        : d.action === "enable"
          ? `${d.strategy} is live on uid ${d.uid}`
          : `${d.strategy} is off`;
    // One transaction: the decision's receipt, the position passed and what applying changes.
    const change: Change = {};
    if (next.status === "done") change.meta = { registrationPos: reg.pos };
    const applying = d !== null && actions.some((a) => a.type === "apply");
    if (applying) change.registry = registryChange(d);
    const receipt = actions.find((a) => a.type === "receipt");
    const strategy = d?.strategy ?? reg.claimed;
    if (receipt !== undefined && strategy !== null) {
      const p = receipt.params as { status: DecisionStatus; detail?: string };
      const detail = p.status === "applied" ? outcome : p.detail;
      await this.record(
        {
          status: p.status,
          registration: reg.id,
          strategy,
          ...(detail === undefined ? {} : { detail }),
          ...(p.status === "held" ? { hold_ends: this.holdEnds(reg.id) } : {}),
        },
        change,
      );
    } else if (change.meta !== undefined || change.registry !== undefined) {
      await this.save(change);
    }
    if (applying && d.action === "enable") await this.deps.keys?.use(d.strategy, d.tradeKey, d.env);
    if (applying && d.action === "disable") await this.takeOff(d.strategy);
    for (const action of actions) {
      const params = action.params as { message?: string; kind?: string; detail?: string };
      if (action.type === "alert") {
        this.deps.alerts.alert(`registration ${reg.id.slice(0, 12)}: ${params.message}`);
      } else if (action.type === "notify" && params.kind === "confirm" && d !== null) {
        this.deps.telegram?.confirm(
          reg.id,
          zh.registrationConfirm(shortCode(reg.id), d, this.holds.seconds),
          zh.REQUEST_BUTTONS,
        );
      } else if (action.type === "notify" && d !== null) {
        if (params.kind === "applied") this.settleRequest(reg.id, "applied", outcome);
        else if (params.kind === "undone")
          this.settleRequest(reg.id, "undone", "undone in Telegram");
        else this.settleRequest(reg.id, "refused", params.detail ?? "refused");
      }
    }
  }

  private settleRequest(id: string, kind: "applied" | "undone" | "refused", outcome: string) {
    const bot = this.deps.telegram;
    const detail = kind === "undone" ? undefined : outcome;
    if (bot != null && bot.confirmed(id)) {
      bot.settle(id, zh.requestOutcome(shortCode(id), kind, detail));
    } else {
      this.deps.alerts.alert(`registration ${id.slice(0, 12)}: ${outcome}`);
    }
  }

  /** Taken off: its key only queries and cancels, and its items are swept (`offline`). */
  private async takeOff(strategy: string): Promise<void> {
    const use = this.state.tradeKeys[strategy];
    if (use !== undefined) await this.deps.keys?.takeOff(strategy, use.keyId);
    await this.offline();
  }

  /**
   * Nothing of an offline strategy stays at the venue or waits for approval. Run every tick,
   * not only as the disable applies: a crash midway, or an order that reaches the venue later
   * (one sent, or stuck, as it was taken off), is swept on the next one. Each order is asked
   * to cancel once per process.
   */
  private async offline(): Promise<void> {
    for (const t of [...this.byId.values()]) {
      const strategy = t.item?.body.strategy;
      if (strategy === undefined || this.live(strategy)) continue;
      if (t.state.matches("awaitingApproval") || t.state.matches("holding")) {
        await this.dispatch(t, { type: "DECLINE", reason: "strategy taken offline" });
      } else if (t.state.matches({ atVenue: "working" }) && t.order !== null) {
        const id = t.id ?? "";
        if (this.canceledOffline.has(id)) continue;
        this.canceledOffline.add(id);
        await this.deps.venue.cancel(this.ref(t));
        await this.query(t);
      }
    }
  }

  async tick(): Promise<void> {
    await this.tickOnce();
  }

  private async tickOnce(): Promise<void> {
    if (this.halted !== null) {
      this.answerHalted();
      return;
    }
    this.deps.telegram?.flush();
    await this.taps();
    await this.registrations();
    await this.offline();
    // Records that waited for their strategy's enable.
    for (const t of [...this.rows.values()].sort((a, b) => a.pos - b.pos)) {
      if (t.state.matches("received")) await this.check(t);
    }
    for (const s of await this.deps.store.itemsAfter(this.itemPos)) {
      await this.handleNew(s);
    }
    for (const a of await this.deps.store.approvalsAfter(this.approvalPos)) {
      this.approvalPos = Math.max(this.approvalPos, a.pos);
      const t = this.byId.get(a.item);
      if (t?.state.matches("received")) this.early.set(a.item, a);
      else if (t !== undefined) await this.approval(t, a);
    }
    await this.consoleUndos();
    const now = this.deps.now().getTime();
    for (const t of [...this.byId.values()]) {
      const waits = t.state.matches("awaitingApproval") || t.state.matches("holding");
      if (waits && t.item !== null && Date.parse(t.item.body.expires_at) <= now) {
        await this.dispatch(t, { type: "EXPIRE" });
      } else if (t.state.matches(HOLD) && this.holds.ended(t.id ?? "")) {
        await this.release(t);
      } else if (t.state.matches({ atVenue: "working" }) || t.state.matches({ atVenue: "stuck" })) {
        await this.query(t);
      }
    }
  }

  /**
   * An undo from the console, recorded in request_undos under the item's id, voids an
   * approval still in its hold exactly as the Telegram button does. One that arrives after the
   * hold ended finds nothing in it and changes nothing.
   */
  private async consoleUndos(): Promise<void> {
    const inHold = [...this.byId.values()].filter((t) => t.id !== null && t.state.matches(HOLD));
    if (inHold.length === 0) return;
    const undone = await this.deps.store.undone(inHold.map((t) => t.id ?? ""));
    for (const t of inHold) if (undone.has(t.id ?? "")) await this.dispatch(t, { type: "UNDO" });
  }

  private async approval(t: Tracked, a: StoredApproval): Promise<void> {
    if (!t.state.matches("awaitingApproval")) return;
    if (!(await verifyApproval(a.item, a.assertion, this.deps.passkey))) {
      this.deps.alerts.alert(`approval for ${a.item} failed verification`);
      return;
    }
    await this.approve(t);
  }

  /**
   * What an unchecked item waits for, or null. While an enable for its strategy is in its hold,
   * or stored behind another registration's hold, it stays unchecked: refusing it as unregistered would look like a real refusal to the
   * strategy. The strategy is read from the unverified record; a record that only claims it is
   * delayed by one hold at most.
   */
  private async waitingFor(t: Tracked): Promise<"WAIT_FOR_ENABLE" | null> {
    const strategy = (t.record as { body?: { strategy?: unknown } } | null)?.body?.strategy;
    const held = this.heldRegistration?.body;
    if (held == null || typeof strategy !== "string") return null;
    if (held.action === "enable" && held.strategy === strategy) return "WAIT_FOR_ENABLE";
    // Registrations are applied one at a time: an enable stored behind another one's hold is
    // waited for too, as long as the strategy is not live already.
    if (this.live(strategy)) return null;
    return (await this.registering(strategy)) ? "WAIT_FOR_ENABLE" : null;
  }

  /** Taps while halted change nothing, but the human is told why. */
  private answerHalted(): void {
    const bot = this.deps.telegram;
    if (bot == null) return;
    const theirs = this.deps.heldElsewhere ?? (() => false);
    for (const tap of bot.takeTaps((id) => !theirs(id))) bot.answer(tap.callbackId, zh.TAP.halted);
  }

  /** Store first, then move by the state machine. */
  private async handleNew(s: StoredItem): Promise<void> {
    const t = this.arrive(s);
    await this.save({ items: [rowOf(t)] });
    await this.check(t);
  }

  private async check(t: Tracked): Promise<void> {
    // Waiting moves only in memory: the row stays `received`, and a restart works it out again.
    const wait = await this.waitingFor(t);
    if (wait !== null) {
      t.state = transition(orderMachine, t.state, { type: wait })[0];
      return;
    }
    if (!t.state.matches({ received: "unchecked" })) {
      t.state = transition(orderMachine, t.state, { type: "WAITED" })[0];
    }
    await this.checkNow(t);
    const early = t.id === null ? undefined : this.early.get(t.id);
    if (early !== undefined && t.id !== null) {
      this.early.delete(t.id);
      await this.approval(t, early);
    }
  }

  private async checkNow(t: Tracked): Promise<void> {
    if (t.id !== null && !t.canonical) {
      await this.dispatch(t, { type: "CHECK_FAILED", reason: "an earlier record has this id" });
      return;
    }
    const oversize = (t.record as { oversize?: unknown }).oversize;
    if (typeof oversize === "number") {
      const reason = `record of ${oversize} bytes is over ${MAX_RECORD_BYTES}`;
      await this.dispatch(t, { type: "CHECK_FAILED", reason });
      return;
    }
    const result = checkItem(t.record, {
      now: this.deps.now(),
      registration: (name) => {
        const c = this.registration(name);
        return c && { ...c, nextNonce: this.state.nonces[name] ?? 0 };
      },
      parent: (pid) => this.parent(pid),
      requestUsedBy: (strategy, requestId) =>
        this.requests.get(requestKey({ strategy, requestId })),
    });
    if (!result.ok) {
      let spent: Change = {};
      if (result.spent) {
        // Only a record whose signature verified can have spent a nonce: its body is an item's.
        spent = this.spent(t.record as Sealed<ItemBody>);
      }
      await this.dispatch(t, { type: "CHECK_FAILED", reason: result.reason }, spent);
      return;
    }
    const item = result.item;
    t.item = item;
    t.order = this.effectiveOrder(item);
    const spent = this.spent(item);
    const refusal = await this.refusal(t);
    await this.dispatch(
      t,
      refusal === null
        ? { type: "CHECKED", cancel: item.body.action.kind === "cancel" }
        : { type: "CHECK_FAILED", reason: refusal },
      spent,
    );
  }

  /**
   * What an item whose signature verified and whose nonce was the expected one uses up, placed
   * or refused: its nonce, and its request id unless an earlier item already holds that.
   */
  private spent(item: Sealed<ItemBody>): Change {
    const used = usedRequest(item);
    return {
      nonces: { [item.body.strategy]: item.body.nonce + 1 },
      ...(used !== null && this.unused(used) ? { requests: [used] } : {}),
    };
  }

  private unused(r: UsedRequest): boolean {
    return !this.requests.has(requestKey(r));
  }

  /**
   * Why the signer refuses this item now, or null: while it is tighten-only, anything that would
   * add a position; a close that the venue's position does not cover. At the end of a hold
   * tighten-only is left to the placing, which withholds it.
   */
  private async refusal(t: Tracked, held = false): Promise<string | null> {
    if (t.item?.body.action.kind === "cancel") return null;
    if (t.order === null || t.item === null) return "parent order is unknown";
    if (this.deps.venue.restricted?.(t.item.body.strategy) === true) {
      return "the strategy's trade key may only query and cancel: add a key the venue allows and enable the strategy with it";
    }
    if (!held && this.state.tightenOnly !== null && !this.reduces(t)) {
      return `tighten-only: ${this.state.tightenOnly}`;
    }
    return this.overVenue(t);
  }

  private async approve(t: Tracked): Promise<void> {
    // The key, tighten-only or the venue's position may have changed while the item waited.
    const refusal = await this.refusal(t);
    if (refusal !== null) {
      await this.dispatch(t, { type: "DECLINE", reason: refusal });
      return;
    }
    await this.dispatch(t, { type: "APPROVE" });
  }

  private get holdMs(): number {
    return this.deps.holdMs ?? DEFAULT_HOLD_MS;
  }

  /** A held item after a restart: the full hold again, and a fresh message with the buttons. */
  private hold(t: Tracked, restarted: boolean): void {
    this.holds.start(t.id ?? "");
    this.notice(t, "confirm", undefined, restarted);
  }

  /** The hold ended, or place now was tapped: the rules once more, then the venue. */
  private async release(t: Tracked): Promise<void> {
    if (t.item !== null && Date.parse(t.item.body.expires_at) <= this.deps.now().getTime()) {
      await this.dispatch(t, { type: "EXPIRE" });
      return;
    }
    const refusal = await this.refusal(t, true);
    await this.dispatch(
      t,
      refusal === null ? { type: "RELEASE" } : { type: "DECLINE", reason: refusal },
    );
  }

  /**
   * The buttons, under the same one-at-a-time discipline as the rest of the tick. They act only
   * on an item in its hold: undo voids it, place now ends the hold. Anything else changes nothing.
   */
  private async taps(): Promise<void> {
    const bot = this.deps.telegram;
    if (bot == null) return;
    const theirs = this.deps.heldElsewhere ?? (() => false);
    for (const tap of bot.takeTaps((id) => !theirs(id))) await this.tap(bot, tap);
  }

  private async tap(bot: Bot, tap: Tap): Promise<void> {
    const reg = this.heldRegistration;
    if (reg?.id === tap.id) {
      if (tapped(tap) === "UNDO") {
        bot.answer(tap.callbackId, zh.TAP.undone);
        await this.stepRegistration(reg, { type: "UNDO" });
      } else {
        bot.answer(tap.callbackId, zh.TAP.applying);
        await this.releaseRegistration(reg);
      }
      return;
    }
    const t = this.byId.get(tap.id);
    if (t === undefined || !t.state.matches(HOLD)) {
      bot.answer(tap.callbackId, zh.TAP.nothing);
      return;
    }
    if (tapped(tap) === "UNDO") {
      await this.dispatch(t, { type: "UNDO" });
      bot.answer(tap.callbackId, zh.TAP.undone);
    } else {
      bot.answer(tap.callbackId, zh.TAP.placing);
      await this.release(t);
    }
  }

  /**
   * What the human reads: a new message, or an edit of the one with the buttons. Never awaited:
   * the bot queues it, and a failure there changes nothing here.
   */
  private notice(t: Tracked, kind: NoticeKind, detail?: string, restarted = false): void {
    const bot = this.deps.telegram;
    if (bot == null) return;
    const code = t.id === null ? null : shortCode(t.id);
    if (t.item === null || t.id === null || code === null) {
      // Refused before its checks passed: nothing of its body is trusted.
      if (kind === "refused") bot.refused(zh.refusedRecord(code, t.pos, detail ?? ""));
      return;
    }
    const body = t.item.body;
    const first = zh.head(body.nonce, code);
    switch (kind) {
      case "digest": {
        if (t.order === null) return;
        const a = body.action;
        const parent =
          a.kind === "reprice" || a.kind === "cancel" ? shortCode(a.parent) : undefined;
        const base = this.deps.consoleUrl;
        const link = base == null ? undefined : `${base}/approve/${t.id}`;
        bot.send(zh.digest(code, body, t.order, parent, link));
        return;
      }
      case "confirm":
        bot.confirm(t.id, zh.confirm(first, this.holdMs / 1000, restarted));
        return;
      case "refused":
        // With no message with buttons it is a line of its own, and those are rate-limited.
        if (bot.confirmed(t.id)) bot.settle(t.id, zh.outcome(first, "refused", detail));
        else bot.refused(zh.outcome(first, "refused", detail));
        return;
      case "placed":
        // Only an approved item has a message to edit; a cancel or a found order has none.
        if (bot.confirmed(t.id)) bot.settle(t.id, zh.outcome(first, "placed"));
        return;
      default:
        bot.settle(t.id, zh.outcome(first, kind, detail));
    }
  }

  /** Commits a change and only then takes it as the signer's state. */
  private async save(change: Change): Promise<void> {
    await this.deps.db.commit(change);
    const m = change.meta;
    if (m !== undefined) {
      if (m.head !== undefined) this.state.head = m.head;
      if (m.tightenOnly !== undefined) this.state.tightenOnly = m.tightenOnly;
      if (m.registrationPos !== undefined) this.state.registrationPos = m.registrationPos;
    }
    Object.assign(this.state.nonces, change.nonces);
    for (const r of change.requests ?? []) this.requests.set(requestKey(r), r.item);
    Object.assign(this.state.registry, change.registry);
    for (const [name, entry] of Object.entries(change.registry ?? {})) {
      if (entry !== null) {
        this.state.tradeKeys[name] = { keyId: entry.tradeKey, uid: entry.uid, env: entry.env };
      }
    }
  }

  /**
   * One transition: the row's new state, the receipts it seals and `also` are committed in one
   * transaction; then the receipts go to the item store and the other effects run.
   */
  private async dispatch(t: Tracked, event: OrderEvent, also: Change = {}): Promise<void> {
    const [next, actions] = transition(orderMachine, t.state, event);
    const receipts: Sealed<ReceiptBody>[] = [];
    let head = this.state.head;
    for (const action of actions) {
      if (action.type !== "receipt" || !t.canonical || t.id === null) continue;
      const params = action.params as { status: ReceiptStatus; detail?: string };
      const r = this.seal(receiptFields(params.status, t.id, params.detail, next), head);
      receipts.push(r);
      head = { seq: r.body.seq, id: r.id };
    }
    await this.save({
      ...also,
      items: [...(also.items ?? []), rowOf({ ...t, state: next })],
      receipts,
      ...(receipts.length > 0 ? { meta: { ...also.meta, head } } : {}),
    });
    t.state = next;
    if (t.id !== null) this.holds.follow(t.id, next.matches(HOLD));
    await this.deliver(receipts);
    for (const action of actions) {
      const params = action.params as { message?: string; kind?: NoticeKind; detail?: string };
      switch (action.type) {
        case "notify":
          if (params.kind !== undefined) this.notice(t, params.kind, params.detail);
          break;
        case "place":
          await this.place(t);
          break;
        case "query":
          await this.query(t);
          break;
        case "alert":
          this.deps.alerts.alert(`${t.id ?? `record ${t.pos}`}: ${params.message}`);
          break;
      }
    }
  }

  private async place(t: Tracked): Promise<void> {
    const action = t.item?.body.action;
    if (action === undefined) throw new Error(`record ${t.pos} has no item`);
    if (action.kind === "cancel") {
      const parent = this.byItem(action.parent);
      if (parent.state.matches("awaitingApproval") || parent.state.matches("holding")) {
        // Withdrawn before it was placed: it never reaches the venue.
        await this.dispatch(parent, { type: "VOID", reason: `withdrawn by cancel ${t.id}` });
      } else if (parent.state.matches("atVenue")) {
        await this.deps.venue.cancel(this.ref(parent));
      }
      await this.dispatch(t, { type: "DONE", filled: "0", avgPrice: null });
      return;
    }
    if (this.state.tightenOnly !== null && !this.reduces(t)) {
      const reason = `approved but not placed: the signer is tighten-only (${this.state.tightenOnly})`;
      await this.dispatch(t, { type: "WITHHOLD", reason });
      return;
    }
    if (action.kind === "reprice") {
      // One live order at a time: the old one must be gone before the new one goes out.
      const parent = this.byItem(action.parent);
      await this.deps.venue.cancel(this.ref(parent));
      const q = await this.deps.venue.query(this.ref(parent));
      if (q.kind !== "done") {
        await this.dispatch(t, { type: "SEND_REFUSED", reason: "parent order is still live" });
        return;
      }
      await this.dispatch(parent, { type: "DONE", filled: q.filled, avgPrice: q.avgPrice });
      const left = subtract(parent.order?.size ?? "0", q.filled);
      if (left === "0") {
        await this.dispatch(t, { type: "SEND_REFUSED", reason: "parent order filled" });
        return;
      }
      if (t.order !== null) t.order = { ...t.order, size: left };
      // Kept with the row before the venue sees it: a later reprice starts from this size.
      await this.save({ items: [rowOf(t)] });
    }
    if (t.order === null) throw new Error(`record ${t.pos} has no order`);
    // The row is in atVenue.sending in the database already: a restart asks before resending.
    const env = t.item?.body.env ?? "demo";
    const r = await this.deps.venue.place({
      ...this.ref(t),
      // Checked against the strategy's registration: a key of the other environment refuses it.
      env,
      side: t.order.side,
      size: t.order.size,
      price: t.order.price,
    });
    if (r.kind === "unknown") {
      await this.dispatch(t, { type: "SEND_UNKNOWN" });
      return;
    }
    await this.dispatch(
      t,
      r.kind === "sent"
        ? { type: "SENT", venueOrderId: r.venueOrderId }
        : { type: "SEND_REFUSED", reason: r.reason },
    );
  }

  private async query(t: Tracked): Promise<void> {
    const q: QueryResult = await this.deps.venue.query(this.ref(t));
    this.unanswered(t, q.kind === "failed");
    if (q.kind !== "absent") this.absentSince.delete(t.id ?? "");
    switch (q.kind) {
      case "live":
        if (t.state.matches({ atVenue: "working" })) {
          if (q.filled !== t.state.context.filled && q.avgPrice !== null) {
            await this.dispatch(t, {
              type: "PARTIAL_FILL",
              filled: q.filled,
              avgPrice: q.avgPrice,
            });
          }
        } else {
          await this.dispatch(t, { type: "LIVE", venueOrderId: q.venueOrderId });
        }
        break;
      case "done":
        await this.dispatch(t, { type: "DONE", filled: q.filled, avgPrice: q.avgPrice });
        break;
      case "absent":
        if (t.state.matches({ atVenue: "uncertain" })) {
          await this.dispatch(t, { type: "NOT_FOUND" });
        } else {
          await this.absent(t);
        }
        break;
      case "failed":
        await this.dispatch(t, { type: "QUERY_FAILED" });
        break;
    }
  }

  /** A working or stuck order the venue says it does not hold; ended once that lasts. */
  private async absent(t: Tracked): Promise<void> {
    const id = t.id ?? "";
    const now = this.deps.now().getTime();
    const since = this.absentSince.get(id) ?? now;
    this.absentSince.set(id, since);
    if (now - since < ABSENT_ENDS_MS) return;
    this.absentSince.delete(id);
    const { filled, avgPrice } = t.state.context;
    this.deps.alerts.alert(
      `order ${id.slice(0, 12)} of ${t.item?.body.strategy ?? "?"}: the venue has had no such ` +
        `order for ${ABSENT_ENDS_MS / 60_000} minutes; ended with what it filled (${filled})`,
    );
    await this.dispatch(t, { type: "DONE", filled, avgPrice });
  }

  /**
   * An order the venue keeps not answering about stays at the venue as far as the signer
   * knows (it is asked again every tick), and a human is told once: the key that placed it may
   * be dead at OKX.
   */
  private unanswered(t: Tracked, failed: boolean): void {
    const id = t.id ?? "";
    if (!failed) {
      this.queryFailures.delete(id);
      return;
    }
    const n = (this.queryFailures.get(id) ?? 0) + 1;
    this.queryFailures.set(id, n);
    if (n === QUERY_FAILURES_TOLD && t.state.matches("atVenue")) {
      this.deps.alerts.alert(
        `order ${id.slice(0, 12)} of ${t.item?.body.strategy ?? "?"}: the venue has not ` +
          `answered about it ${n} times; it stays at the venue as far as the signer knows`,
      );
    }
  }

  /** The daily signed chain head, forwarded to Telegram for an outside record. */
  async writeChainHead(): Promise<void> {
    if (this.halted !== null) return;
    const r = this.seal({ status: "chain_head" }, this.state.head);
    await this.save({ receipts: [r], meta: { head: { seq: r.body.seq, id: r.id } } });
    await this.deliver([r]);
  }

  /**
   * A decision about a registration: its receipt, chained like any other and committed in one
   * transaction with `also`, the change it records.
   */
  async record(fields: DecisionFields, also: Change = {}): Promise<void> {
    if (this.halted !== null) throw new Error(`signer halted: ${this.halted}`);
    const r = this.seal(fields, this.state.head);
    await this.save({
      ...also,
      receipts: [r],
      meta: { ...also.meta, head: { seq: r.body.seq, id: r.id } },
    });
    await this.deliver([r]);
  }

  /**
   * Whether any order of the strategy is at the venue or may be: being sent, uncertain, working,
   * being canceled or stuck. Such an order is queried and canceled with the key that placed it.
   */
  ordersAtVenue(strategy: string): number {
    let n = 0;
    for (const t of this.byId.values()) {
      if (t.item?.body.strategy === strategy && t.state.matches("atVenue")) n += 1;
    }
    return n;
  }

  /** When the hold of `id` ends, as a receipt states it. */
  private holdEnds(id: string): string {
    return isoSeconds(new Date(this.holds.ends(id) ?? this.deps.now().getTime()));
  }

  private seal(
    fields: Pick<
      ReceiptBody,
      "status" | "item" | "detail" | "fill" | "registration" | "strategy" | "hold_ends"
    >,
    head: ChainHead | null,
  ): Sealed<ReceiptBody> {
    const body: ReceiptBody = {
      version: 1,
      type: "receipt",
      seq: head === null ? 0 : head.seq + 1,
      prev: head === null ? GENESIS : head.id,
      ts: isoSeconds(this.deps.now()),
      ...fields,
    };
    return seal(body, this.deps.receiptKey);
  }

  private async deliver(receipts: Sealed<ReceiptBody>[]): Promise<void> {
    for (const r of receipts) {
      await this.deps.store.appendReceipt(r);
      await this.deps.db.delivered(r.body.seq);
    }
  }
}

/** Neither part can hold a space (contracts/schemas), so the pair reads back unambiguously. */
const requestKey = (r: Pick<UsedRequest, "strategy" | "requestId">) =>
  `${r.strategy} ${r.requestId}`;

/** The request id an item uses. */
function usedRequest(item: Sealed<ItemBody>): UsedRequest {
  const { strategy, request_id: requestId } = item.body;
  return { strategy, requestId, item: item.id };
}

const STRATEGY = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const claimedStrategy = (body: unknown): string | null => {
  const name = (body as { strategy?: unknown } | null)?.strategy;
  return typeof name === "string" && STRATEGY.test(name) ? name : null;
};

/** A new enable replaces the manifest and keys; a disable drops the item key. */
function registryChange(d: Decision): Record<string, RegistryEntry> {
  return {
    [d.strategy]:
      d.action === "enable"
        ? {
            publicKey: d.publicKey,
            manifest: d.manifest,
            env: d.env,
            tradeKey: d.tradeKey,
            uid: d.uid,
          }
        : null,
  };
}

function rowOf(t: Pick<Tracked, "pos" | "id" | "record" | "state" | "order">): ItemRow {
  return {
    pos: t.pos,
    id: t.id,
    record: t.record,
    // Why an unchecked item waits is not stored: a restart works it out again.
    state: t.state.matches("received") ? "received" : t.state.value,
    context: t.state.context,
    order: t.order,
  };
}

function receiptFields(
  status: ReceiptStatus,
  item: string,
  detail: string | undefined,
  next: Snapshot,
): Pick<ReceiptBody, "status" | "item" | "detail" | "fill"> {
  const ctx = next.context;
  const fill =
    (status === "filled" || status === "working") && ctx.avgPrice != null
      ? { fill: { size: ctx.filled, avg_price: ctx.avgPrice } }
      : {};
  return {
    status,
    item,
    ...(detail === undefined ? {} : { detail: detail.slice(0, 500) }),
    ...fill,
  };
}

function minimum(a: string, b: string): string {
  return compareDecimal(a, b) <= 0 ? a : b;
}

const add = (a: string, b: string): string => arithmetic(a, b, 1n);
/** a - b for schema decimals with a >= b. */
const subtract = (a: string, b: string): string => arithmetic(a, b, -1n);

function arithmetic(a: string, b: string, sign: bigint): string {
  const scale = Math.max(a.split(".")[1]?.length ?? 0, b.split(".")[1]?.length ?? 0);
  const toInt = (s: string) => {
    const [i = "0", f = ""] = s.split(".");
    return BigInt(i + f.padEnd(scale, "0"));
  };
  const r = (toInt(a) + sign * toInt(b)).toString().padStart(scale + 1, "0");
  const whole = scale === 0 ? r : `${r.slice(0, -scale)}.${r.slice(-scale)}`;
  return whole.includes(".") ? whole.replace(/\.?0+$/, "") : whole;
}
