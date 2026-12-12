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
import { checkItem, compareDecimal, multiplyDecimal } from "./checks.ts";
import type { Parent } from "./checks.ts";
import { GENESIS, clientOrderId, publicKeyFromHex, seal } from "./codec.ts";
import type { Sealed } from "./codec.ts";
import { HOLD, HoldClock, tapped } from "./hold.ts";
import { orderMachine } from "./order.ts";
import type { NoticeKind, OrderEvent, ReceiptStatus } from "./order.ts";
import type { BookPosition } from "./close-request.ts";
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
import type { Manifest, ManifestLimits, Tunable } from "./contracts.ts";
import { checkRegistration, registrationMachine, slotsOf } from "./registration.ts";
import type { Decision, RegistrationEvent } from "./registration.ts";
import { checkOrder, dailyCap, tighter } from "./rules.ts";
import type { Limits, Rules } from "./rules.ts";
import { isItem } from "./schema.ts";
import { shortCode } from "./shortcode.ts";
import type {
  Change,
  ItemRow,
  Rebuild,
  RegistryEntry,
  StateDb,
  TunedRow,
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
  /** The manifest last approved for each strategy, live or taken off. */
  approved: Record<string, Manifest>;
  registrationPos: number;
  /** The last limit change settled (limits.ts). */
  limitPos: number;
  /** Limits set by a limit change, by strategy and limit, each for the version it names. */
  tuned: Record<string, Partial<Record<Tunable, TunedRow>>>;
}

export interface StrategyConfig {
  publicKey: KeyObject;
  subaccount: string;
  /** Trade slots of its approved manifest; null for one registered by the retired version 1. */
  slots: string[] | null;
  /** The environment the human enabled it for. */
  env: Env;
}

export interface SignerDeps {
  store: ItemStore;
  venue: Venue;
  db: StateDb;
  alerts: Alerts;
  receiptKey: KeyObject;
  strategies: ReadonlyMap<string, StrategyConfig>;
  passkey: PasskeyConfig | null;
  rules: Rules;
  now: () => Date;
  /** The signer's own bot; without it nothing is sent and no tap is read. */
  telegram?: Bot | null;
  /** How long an approved item waits before it is placed (`approval_hold_seconds`). */
  holdMs?: number;
  /** Ids held by someone else reading the same bot (key intake): their taps are not ours. */
  heldElsewhere?: (id: string) => boolean;
  /**
   * Whether the trade key of a manifest's slot is stored and enabled. Until it is, the signer
   * refuses that slot's items (version 2 only). Absent: every slot counts as held.
   */
  tradeKeyHeld?: (subaccount: string, slot: string) => boolean;
  /** Whether a trade key for the strategy's slot was entered and is still being settled. */
  tradeKeyPending?: (strategy: string, slot: string) => boolean;
  /**
   * Whether a human's close request is in effect for a strategy (close-request.ts, #72). Absent:
   * none is, and every close waits for an approval of its own.
   */
  closeRequests?: {
    inEffect(id: string, strategy: string): boolean;
    /** Whether any close request is in effect for the strategy: its opens are refused. */
    closing(strategy: string): boolean;
  } | null;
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

const FINAL: ReadonlySet<string> = new Set(["filled", "canceled", "rejected", "expired", "voided"]);
/** States in which an item may still reach the venue or is there. */
const ACTIVE = ["awaitingApproval", "holding", "atVenue"] as const;

/** Larger records are kept only as their size: a flood of them cannot fill the database. */
export const MAX_RECORD_BYTES = 16 * 1024;
/** After this many queries in a row the venue did not answer, a human is told about the order. */
export const QUERY_FAILURES_TOLD = 3;

const isoSeconds = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

const emptyMemory = (): Memory => ({
  head: null,
  nonces: {},
  tightenOnly: null,
  registry: {},
  approved: {},
  registrationPos: 0,
  limitPos: 0,
  tuned: {},
});

export class Signer {
  private state: Memory = emptyMemory();
  private readonly rows = new Map<number, Tracked>();
  private readonly byId = new Map<string, Tracked>();
  private itemPos = 0;
  private approvalPos = 0;
  /** The item that used each request id, by strategy and request id; as committed. */
  private readonly requests = new Map<string, string>();
  /** Accepted items other than cancels, by strategy and UTC day; rebuilt from receipts. */
  private readonly accepted = new Map<string, number>();
  /** When each item's and registration's hold ends. */
  private readonly holds = new HoldClock(
    () => this.deps.now().getTime(),
    () => this.holdMs,
  );
  /** A verified registration in its hold; at most one, since they apply in order. */
  private heldRegistration: Registration | null = null;
  /** Approvals that arrived for an item not checked yet: applied once it waits for one. */
  private readonly early = new Map<string, StoredApproval>();
  /** Closes named under a close request whose digest waits: sent if they come to wait (#72). */
  private readonly digestHeld = new Set<string>();
  /** The books of each strategy, computed once a tick (#72). */
  private booksThisTick = new Map<string, Promise<BookPosition[]>>();
  /** Closes refused against the venue's position, alerted once each (#72). */
  private readonly venueShort = new Set<string>();
  /** Queries in a row the venue did not answer, by item id. */
  private readonly queryFailures = new Map<string, number>();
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
        approved: loaded.approved,
        registrationPos: meta.registrationPos,
        limitPos: meta.limitPos,
        tuned: {},
      };
      for (const row of loaded.tuned) this.keepTuned(row);
      rebuild = meta.rebuild;
      for (const r of loaded.requests) this.requests.set(requestKey(r), r.item);
      if (rebuild === null) for (const row of loaded.items) this.load(row);
    }
    let receipts: Sealed<ReceiptBody>[];
    try {
      receipts = await this.deliverPending(loaded?.outbox ?? []);
      this.state.head = verifyChain(receipts, createPublicKey(receiptKey), this.state.head);
    } catch (error) {
      if (!(error instanceof ChainBroken)) throw error;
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
    await this.save({ meta: this.metaOf() });
    // Before any record is checked: an enable in its hold makes its strategy's records wait.
    await this.registrations();
    if (rebuild !== null) {
      await this.rebuild(receipts, rebuild, lost);
    } else {
      this.count(receipts);
      await this.resume();
    }
  }

  private metaOf() {
    const { head, tightenOnly, registrationPos, limitPos } = this.state;
    return { head, tightenOnly, registrationPos, limitPos };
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
   * Rebuild every item's state from its last receipt: once after importing state.json, or
   * after the signer's own database was lost (then tighten-only).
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
    this.count(receipts);
    await this.save({
      items: [...this.rows.values()].map(rowOf),
      nonces,
      requests: [...requests.values()],
      meta: { rebuild: null },
    });
    for (const t of unchecked) await this.check(t);
    for (const { t, place } of resume) {
      if (place) this.hold(t, true);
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
      filled: s.context.filled,
      side: t.order.side,
      instrument: t.order.instrument,
      opens: this.root(t)?.kind === "open",
      slot: t.item.body.slot ?? null,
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

  /** The parent a close, or a reprice of one, takes back from; null for anything else. */
  private closes(t: Tracked): string | null {
    const a = this.root(t);
    return a?.kind === "close" ? a.parent : null;
  }

  /**
   * Why a close would trade past flat: what the parent filled, less what its other closes have
   * filled or may still fill. A close that ended gives back what it did not fill.
   */
  private overClose(t: Tracked): string | null {
    const action = t.item?.body.action;
    if (action?.kind !== "close") return null;
    const parent = this.byId.get(action.parent);
    if (parent === undefined) return `parent ${action.parent} is unknown`;
    let taken = "0";
    for (const c of this.rows.values()) {
      if (c === t || c.order === null || c.state.matches("received")) continue;
      if (this.closes(c) !== action.parent) continue;
      const done = typeof c.state.value === "string" && FINAL.has(c.state.value);
      taken = add(taken, done ? c.state.context.filled : c.order.size);
    }
    const filled = parent.state.context.filled;
    if (compareDecimal(add(taken, action.order.size), filled) <= 0) return null;
    return `close size ${action.order.size} exceeds what is left to close: ${subtract(filled, minimum(taken, filled))} (filled ${filled}, other closes ${taken})`;
  }

  private ref(t: Tracked): OrderRef {
    if (t.order === null || t.item === null) throw new Error("a cancel has no order of its own");
    const slot = t.item.body.slot;
    return {
      clOrdId: clientOrderId(t.item.id),
      subaccount: t.item.body.subaccount,
      ...(slot === undefined ? {} : { slot }),
      instrument: t.order.instrument,
    };
  }

  private byItem(id: string): Tracked {
    const t = this.byId.get(id);
    if (t === undefined) throw new Error(`item ${id} is not tracked`);
    return t;
  }

  /** A registered strategy's key and subaccount: a human's latest decision, else the config. */
  registration(name: string): StrategyConfig | undefined {
    const registry = this.state.registry;
    if (!Object.hasOwn(registry, name)) return this.deps.strategies.get(name);
    const r = registry[name];
    return r == null
      ? undefined
      : {
          publicKey: publicKeyFromHex(r.publicKey),
          subaccount: r.subaccount,
          slots: slotsOf(r.manifest),
          // Registered before 2026-12-12, when the whole signer was demo.
          env: r.env ?? "demo",
        };
  }

  /**
   * The environment whose public data the strategy's checks read: its registration's. A
   * strategy taken off keeps only books, whose expiry OKX defines alike in both environments.
   * An order is checked against the registration itself.
   */
  envOf(strategy: string): Env {
    return this.registration(strategy)?.env ?? "demo";
  }

  /** Whether the strategy is registered at the signer and not taken off. */
  live(strategy: string): boolean {
    return this.registration(strategy) !== undefined;
  }

  /** The strategy's live version: its manifest's hash, or null when it is not live (#72). */
  version(strategy: string): string | null {
    if (!this.live(strategy)) return null;
    const m = this.manifest(strategy);
    return m === null ? "live" : manifestHash(m);
  }

  /**
   * The strategy's books with instruments past the expiry in their venue definition left out,
   * as the exposure limits leave them out; computed once a tick. An instrument whose terms the
   * venue does not give stays in.
   */
  books(strategy: string): Promise<BookPosition[]> {
    let b = this.booksThisTick.get(strategy);
    if (b === undefined) {
      b = this.unexpired(this.ledger(strategy), this.envOf(strategy));
      this.booksThisTick.set(strategy, b);
    }
    return b;
  }

  private async unexpired(books: BookPosition[], env: Env): Promise<BookPosition[]> {
    const now = this.deps.now().getTime();
    const out: BookPosition[] = [];
    for (const p of books) {
      const terms = await this.deps.venue.contractTerms(p.instrument, env);
      if (terms?.expiresAt != null && terms.expiresAt.getTime() <= now) continue;
      out.push(p);
    }
    return out;
  }

  /**
   * The strategy's positions in the signer's own books, by instrument: what its opens filled,
   * less what closes of them filled, short for a sold open and long for a bought one. Only
   * positions that are not flat; an instrument held both ways is netted.
   */
  private ledger(strategy: string): BookPosition[] {
    const sides = new Map<string, { long: string; short: string }>();
    for (const [instrument, side, held] of this.heldOpens(strategy)) {
      const was = sides.get(instrument) ?? { long: "0", short: "0" };
      if (side === "sell") was.short = add(was.short, held);
      else was.long = add(was.long, held);
      sides.set(instrument, was);
    }
    const out: BookPosition[] = [];
    for (const [instrument, { long, short }] of sides) {
      const order = compareDecimal(long, short);
      if (order === 0) continue;
      out.push(
        order > 0
          ? { instrument, side: "long", contracts: subtract(long, short) }
          : { instrument, side: "short", contracts: subtract(short, long) },
      );
    }
    return out.sort((a, b) => a.instrument.localeCompare(b.instrument));
  }

  /** Per open chain of the strategy: its instrument, its side, and what it holds filled. */
  private heldOpens(strategy: string): [string, "buy" | "sell", string][] {
    const chains = new Map<Tracked, { filled: string; closed: string }>();
    const chainOf = (root: Tracked) => {
      let c = chains.get(root);
      if (c === undefined) chains.set(root, (c = { filled: "0", closed: "0" }));
      return c;
    };
    for (const c of this.rows.values()) {
      if (c.item?.body.strategy !== strategy || c.order === null || c.state.matches("received")) {
        continue;
      }
      const root = this.chainRoot(c);
      if (root?.item == null) continue;
      const action = root.item.body.action;
      if (action.kind === "close") {
        const parent = this.byId.get(action.parent);
        const opened = parent === undefined ? undefined : this.chainRoot(parent);
        if (opened !== undefined) {
          const chain = chainOf(opened);
          chain.closed = add(chain.closed, c.state.context.filled);
        }
        continue;
      }
      const chain = chainOf(root);
      chain.filled = add(chain.filled, c.state.context.filled);
    }
    const out: [string, "buy" | "sell", string][] = [];
    for (const [root, chain] of chains) {
      const held = subtract(chain.filled, minimum(chain.closed, chain.filled));
      if (root.order === null || compareDecimal(held, "0") === 0) continue;
      out.push([root.order.instrument, root.order.side, held]);
    }
    return out;
  }

  /**
   * Why a close, or a reprice of one, naming a close request may not go without an approval of
   * its own, or null when it may (#72). The signer must not be tighten-only; the item must not
   * have expired; the request must be in effect for the item's strategy; the item must reduce: a
   * close, or a reprice of a close that names the same request; on its instrument it must trade
   * against the side the signer's books hold; and what it and the strategy's other working closes
   * may still fill must pass neither those books nor the position the venue reports. The books
   * are the signer's own record and can be wrong (a position closed by hand at the venue,
   * liquidated or settled), so a close the venue's position does not cover would open the other
   * way: it waits, and an unanswered query waits too. Anything else waits for an approval.
   */
  private async letThroughRefusal(t: Tracked): Promise<string | null> {
    const item = t.item;
    const action = item?.body.action;
    if (item == null || t.order === null || action === undefined) return "no order";
    // After its own records were lost, the books come from records it could not verify.
    if (this.state.tightenOnly !== null) return `tighten-only: ${this.state.tightenOnly}`;
    if (Date.parse(item.body.expires_at) <= this.deps.now().getTime()) return "expired";
    if (action.kind !== "close" && action.kind !== "reprice") return "not a close";
    const request = action.close_request;
    if (request === undefined) return "names no close request";
    const strategy = item.body.strategy;
    if (this.deps.closeRequests?.inEffect(request, strategy) !== true) {
      return "its close request is not in effect";
    }
    const root = this.root(t);
    if (root?.kind !== "close") return "does not reduce";
    // A close running from before the request names none; its reprices, which name the
    // request, go through under it like the closes made after it.
    if (root.close_request !== undefined && root.close_request !== request) {
      return "its close names another close request";
    }
    const instrument = t.order.instrument;
    const book = (await this.books(strategy)).find((p) => p.instrument === instrument);
    if (book === undefined) return `no position in ${instrument} in the signer's books`;
    // A sold open is closed by buying, a bought one by selling: the order must trade against it.
    if ((book.side === "short") !== (t.order.side === "buy")) return "would not reduce";
    const replaced = action.kind === "reprice" ? action.parent : null;
    let working = this.unfilledClose(t);
    for (const c of this.rows.values()) {
      if (c === t || c.id === replaced || c.item?.body.strategy !== strategy) continue;
      if (c.order?.instrument !== instrument || this.closes(c) === null) continue;
      if (!(["holding", "atVenue"] as const).some((v) => c.state.matches(v))) continue;
      working = add(working, this.unfilledClose(c));
    }
    if (compareDecimal(working, book.contracts) > 0) {
      return `closes of ${working} would pass the ${book.contracts} held in ${instrument}`;
    }
    const { subaccount, slot } = item.body;
    const held = await this.deps.venue.position({
      subaccount,
      ...(slot === undefined ? {} : { slot }),
      instrument,
    });
    if (held === null) return `the venue did not say its position in ${instrument}`;
    const short = held.startsWith("-");
    const size = short ? held.slice(1) : held;
    if (compareDecimal(size, "0") === 0 || short !== (book.side === "short")) {
      return this.venueRefusal(
        t,
        `the venue holds ${held} in ${instrument}, not the books' ${book.side} ${book.contracts}`,
      );
    }
    if (compareDecimal(working, size) > 0) {
      return this.venueRefusal(
        t,
        `closes of ${working} would pass the ${size} the venue holds in ${instrument}`,
      );
    }
    return null;
  }

  /** A close the venue's position does not cover: it waits, and the human is told once. */
  private venueRefusal(t: Tracked, reason: string): string {
    const id = t.id ?? "";
    if (!this.venueShort.has(id)) {
      this.venueShort.add(id);
      this.deps.alerts.alert(`close ${shortCode(id)} waits for an approval: ${reason}`);
    }
    return reason;
  }

  /** What a close may still fill: its size less what it filled. */
  private unfilledClose(t: Tracked): string {
    if (t.order === null) return "0";
    const filled = t.state.context.filled;
    return subtract(t.order.size, minimum(filled, t.order.size));
  }

  /** Whether an item names a close request now in effect: its digest waits to see if it goes. */
  private namesRequestInEffect(t: Tracked): boolean {
    const a = t.item?.body.action;
    if (a === undefined || (a.kind !== "close" && a.kind !== "reprice")) return false;
    const request = a.close_request;
    const strategy = t.item?.body.strategy ?? "";
    return request !== undefined && this.deps.closeRequests?.inEffect(request, strategy) === true;
  }

  /**
   * A close waiting for approval that names a close request in effect goes at once, after the
   * rules (#72), and the human reads that it went. One that may not waits for an approval of its
   * own, as before, and the human reads the digest that asks for one.
   */
  private async letThrough(t: Tracked): Promise<void> {
    if (!t.state.matches("awaitingApproval") || t.id === null || t.item === null) return;
    const a = t.item.body.action;
    if ((a.kind !== "close" && a.kind !== "reprice") || a.close_request === undefined) return;
    if ((await this.letThroughRefusal(t)) !== null) {
      this.releaseDigest(t);
      return;
    }
    const refusal = await this.refusal(t);
    if (refusal !== null) {
      this.digestHeld.delete(t.id);
      await this.dispatch(t, { type: "DECLINE", reason: refusal });
      return;
    }
    this.digestHeld.delete(t.id);
    const request = shortCode(a.close_request);
    await this.dispatch(t, { type: "LET_THROUGH", detail: `close request ${request}` });
    const bot = this.deps.telegram;
    if (bot != null && t.order !== null) {
      const parent = shortCode(a.parent);
      bot.send(zh.letThrough(shortCode(t.id), t.item.body, t.order, parent, request));
    }
  }

  /** Sends a digest held back for a close that, after all, waits for an approval. */
  private releaseDigest(t: Tracked): void {
    if (t.id === null || !this.digestHeld.delete(t.id)) return;
    const bot = this.deps.telegram;
    const a = t.item?.body.action;
    if (bot == null || t.item == null || t.order === null || a === undefined) return;
    const parent = a.kind === "open" ? undefined : shortCode(a.parent);
    bot.send(zh.digest(shortCode(t.id), t.item.body, t.order, parent));
  }

  /** The approved manifest of a strategy that is live by version 2, or null. */
  manifest(name: string): Manifest | null {
    return this.state.registry[name]?.manifest ?? null;
  }

  /**
   * Why a verified version 2 registration does not follow from what is approved, or null. An
   * enable must name the manifest last approved for the strategy as `previous` (null if none),
   * or carry that same manifest again; a disable must name the live one.
   */
  private sequenceRefusal(d: Decision): string | null {
    if (d.action === "disable") {
      const live = this.state.registry[d.strategy]?.manifest ?? null;
      const liveHash = live === null ? null : manifestHash(live);
      return liveHash === d.manifestHash ? null : "names a manifest that is not the live one";
    }
    const now = this.state.registry[d.strategy];
    // One environment at a time: a move is a disable, then an enable for the other one.
    if (now != null && (now.env ?? "demo") !== d.env) {
      return `${d.strategy} is live for ${now.env ?? "demo"}: take it off before enabling it for ${d.env}`;
    }
    const owner = this.subaccountOwner(d.subaccount, d.strategy);
    if (owner !== null) return `subaccount ${d.subaccount} belongs to ${owner}`;
    // The uid as well as the name: every key check compares the uid. Only a manifest names
    // one, so a strategy registered by the retired version 1 holds none.
    const uid = subaccountUidProblem(d.manifest, this.state.approved);
    if (uid !== null) return uid;
    const last = this.state.approved[d.strategy];
    const lastHash = last === undefined ? null : manifestHash(last);
    if (d.manifestHash === lastHash || d.manifest.previous === lastHash) return null;
    return lastHash === null
      ? "names a previous manifest, but none was approved for this strategy"
      : "does not replace the manifest last approved";
  }

  /**
   * Another strategy that is live in this subaccount, or has a manifest approved for it, or
   * null. Two strategies in one subaccount would share positions, so neither's limits would
   * hold; one that is off may still hold positions there. One registered by the retired
   * version 1 can never trade again, so it holds none.
   */
  private subaccountOwner(subaccount: string, except: string): string | null {
    const names = new Set([
      ...this.deps.strategies.keys(),
      ...Object.keys(this.state.registry),
      ...Object.keys(this.state.approved),
    ]);
    for (const name of names) {
      if (name === except) continue;
      const r = this.registration(name);
      if (r !== undefined && r.slots !== null && r.subaccount === subaccount) return name;
      if (this.state.approved[name]?.subaccount === subaccount) return name;
    }
    return null;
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
      const out = verified.ok ? this.sequenceRefusal(verified.decision) : null;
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

  /** The hold ended or place now was tapped: applied exactly as before the hold, unless expired. */
  private async releaseRegistration(reg: Registration): Promise<void> {
    const expired = Date.parse(reg.body?.expiresAt ?? "") <= this.deps.now().getTime();
    await this.stepRegistration(reg, { type: expired ? "EXPIRE" : "RELEASE" });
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
          ? `${d.strategy} is live on ${d.subaccount}`
          : `${d.strategy} is off`;
    // One transaction: the decision's receipt, the position passed and what applying changes.
    const change: Change = {};
    if (next.status === "done") change.meta = { registrationPos: reg.pos };
    const applying = d !== null && actions.some((a) => a.type === "apply");
    if (applying) {
      change.registry = registryChange(d);
      // A new live version starts from its manifest's values (#72).
      change.untune = [d.strategy];
    }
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

  /** Nothing of an offline strategy stays at the venue or waits for approval. */
  private async takeOff(strategy: string): Promise<void> {
    for (const t of [...this.byId.values()]) {
      if (t.item?.body.strategy !== strategy) continue;
      if (t.state.matches("awaitingApproval") || t.state.matches("holding")) {
        await this.dispatch(t, { type: "DECLINE", reason: "strategy taken offline" });
      } else if (t.state.matches({ atVenue: "working" }) && t.order !== null) {
        await this.deps.venue.cancel(this.ref(t));
        await this.query(t);
      }
    }
  }

  async tick(): Promise<void> {
    this.booksThisTick = new Map();
    try {
      await this.tickOnce();
    } finally {
      // Fills read this tick change the books: whoever asks next reads them anew.
      this.booksThisTick = new Map();
    }
  }

  private async tickOnce(): Promise<void> {
    if (this.halted !== null) {
      this.answerHalted();
      return;
    }
    this.deps.telegram?.flush();
    await this.taps();
    await this.registrations();
    // Records that waited for their strategy's enable or their slot's trade key.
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
    // A close that arrived before its close request came into effect goes once it is.
    for (const t of [...this.byId.values()]) await this.letThrough(t);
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
   * An undo from the console (#72), recorded in request_undos under the item's id, voids an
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
   * What an unchecked item waits for, or null. While an enable for its strategy is in its hold
   * it stays unchecked: refusing it as unregistered would look like a real refusal to the
   * strategy. While the trade key for its slot was entered but is not settled, it waits too: a
   * strategy started the moment its read key arrived does not have its first order rejected
   * for a key a moment away. The strategy is read from the unverified record; a record that
   * only claims it is delayed by one hold at most.
   */
  private waitingFor(t: Tracked): "WAIT_FOR_ENABLE" | "WAIT_FOR_KEY" | null {
    const body = (t.record as { body?: { strategy?: unknown; slot?: unknown } } | null)?.body;
    const { strategy, slot } = body ?? {};
    if (
      typeof strategy === "string" &&
      typeof slot === "string" &&
      this.deps.tradeKeyPending?.(strategy, slot) === true
    ) {
      return "WAIT_FOR_KEY";
    }
    const held = this.heldRegistration?.body;
    if (held == null || held.action !== "enable") return null;
    return strategy === held.strategy ? "WAIT_FOR_ENABLE" : null;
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
    const wait = this.waitingFor(t);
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
    await this.letThrough(t);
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
   * Why the signer's own rules refuse this item now, or null. At the end of a hold the item is
   * already counted for the day, and tighten-only is left to the placing, which withholds it.
   */
  private async refusal(t: Tracked, held = false): Promise<string | null> {
    const kind = t.item?.body.action.kind;
    if (!held && this.state.tightenOnly !== null && (kind === "open" || kind === "reprice")) {
      return `tighten-only: ${this.state.tightenOnly}`;
    }
    if (kind === "cancel") return null;
    if (t.order === null || t.item === null) return "parent order is unknown";
    // While a close request is in effect the strategy only closes (#72): no open, nor a reprice
    // that would put an open back at the venue. The supervisor's pause is what lasts beyond it.
    if (this.counts(t) && this.deps.closeRequests?.closing(t.item.body.strategy) === true) {
      return `a close request is in effect for ${t.item.body.strategy}: no new positions`;
    }
    const over = this.overClose(t);
    if (over !== null) return over;
    const { strategy, subaccount, slot } = t.item.body;
    if (slot !== undefined && this.deps.tradeKeyHeld?.(subaccount, slot) === false) {
      return `no trade key for slot ${slot} yet`;
    }
    // A limit a human lowered binds new positions only: an item that reduces, a close or a
    // reprice of one, is checked against the manifest's own values (#72).
    const limits = this.counts(t) ? this.limitsInForce(strategy) : this.limitsOf(strategy);
    const cap = dailyCap(this.deps.rules, limits);
    // A held item was counted when it was approved.
    if (cap !== null && this.counts(t) && this.acceptedToday(strategy) - (held ? 1 : 0) >= cap) {
      return `${strategy} has reached ${cap} orders today (UTC)`;
    }
    const mark = await this.deps.venue.mark(t.order.instrument, this.envOf(strategy));
    const refused = checkOrder(t.order, mark, this.deps.rules, limits);
    if (refused !== null || !this.counts(t)) return refused;
    return this.exposureRefusal(t, limits);
  }

  /**
   * Whether this item, counted as working, would take its strategy past the cumulative limits:
   * contracts open (filled opens less filled closes, plus what working opens may still fill)
   * and their notional in the coin, from the venue's contract terms. Closes only reduce it, and
   * an instrument past the expiry in its venue definition no longer counts.
   */
  private async exposureRefusal(t: Tracked, limits: Limits | null): Promise<string | null> {
    const maxContracts = tighter(this.deps.rules.maxOpenContracts, limits?.max_open_contracts);
    const maxNotional = tighter(this.deps.rules.maxNotional, limits?.max_notional);
    if (maxContracts === null && maxNotional === null) return null;
    const strategy = t.item?.body.strategy ?? "";
    const now = this.deps.now().getTime();
    let total = "0";
    let notional = "0";
    for (const [instrument, contracts] of this.openContracts(strategy, t)) {
      const terms = await this.deps.venue.contractTerms(instrument, this.envOf(strategy));
      if (terms === null) return `no contract terms for ${instrument} from the venue`;
      if (terms.expiresAt !== null && terms.expiresAt.getTime() <= now) continue;
      total = add(total, contracts);
      notional = add(notional, multiplyDecimal(contracts, terms.size));
    }
    if (maxContracts !== null && compareDecimal(total, maxContracts) > 0) {
      return `${strategy} would hold ${total} contracts open, over its limit of ${maxContracts}`;
    }
    if (maxNotional === null) return null;
    if (compareDecimal(notional, maxNotional) > 0) {
      return `${strategy} would hold ${notional} notional open, over its limit of ${maxNotional}`;
    }
    return null;
  }

  /** Contracts a strategy holds or may hold open, by instrument, counting `extra` as working. */
  private openContracts(strategy: string, extra: Tracked): Map<string, string> {
    // Per open chain: what its items filled, less what closes of it filled; and its tip.
    const chains = new Map<Tracked, { filled: string; closed: string; tip: Tracked | null }>();
    const chainOf = (root: Tracked) => {
      let c = chains.get(root);
      if (c === undefined) chains.set(root, (c = { filled: "0", closed: "0", tip: null }));
      return c;
    };
    for (const c of this.rows.values()) {
      if (c.item?.body.strategy !== strategy || c.order === null) continue;
      if (c !== extra && c.state.matches("received")) continue;
      const root = this.chainRoot(c);
      if (root?.item == null) continue;
      const action = root.item.body.action;
      if (action.kind === "close") {
        const parent = this.byId.get(action.parent);
        const opened = parent === undefined ? undefined : this.chainRoot(parent);
        if (opened !== undefined) {
          const chain = chainOf(opened);
          chain.closed = add(chain.closed, c.state.context.filled);
        }
        continue;
      }
      const chain = chainOf(root);
      chain.filled = add(chain.filled, c.state.context.filled);
      const active = c === extra || ACTIVE.some((v) => c.state.matches(v));
      if (active && (chain.tip === null || c.pos > chain.tip.pos)) chain.tip = c;
    }
    const out = new Map<string, string>();
    for (const [root, chain] of chains) {
      const held = subtract(chain.filled, minimum(chain.closed, chain.filled));
      const pending = chain.tip === null ? "0" : this.unfilled(chain.tip);
      const total = add(held, pending);
      const instrument = root.order?.instrument;
      // A refused item holds nothing: its instrument needs no contract terms.
      if (instrument === undefined || compareDecimal(total, "0") === 0) continue;
      out.set(instrument, add(out.get(instrument) ?? "0", total));
    }
    return out;
  }

  /** What a working open may still fill; a reprice not yet placed takes over its parent's. */
  private unfilled(t: Tracked): string {
    const action = t.item?.body.action;
    const source =
      action?.kind === "reprice" && !t.state.matches("atVenue") ? this.byId.get(action.parent) : t;
    if (source?.order == null) return "0";
    const filled = source.state.context.filled;
    return subtract(source.order.size, minimum(filled, source.order.size));
  }

  /** The first item of a reprice chain: the item itself unless it is a reprice. */
  private chainRoot(t: Tracked): Tracked | undefined {
    let c: Tracked | undefined = t;
    while (c?.item?.body.action.kind === "reprice") c = this.byId.get(c.item.body.action.parent);
    return c;
  }

  /** A registered strategy's own limits; a strategy from the deploy config has none. */
  private limitsOf(strategy: string): Limits | null {
    const r = this.state.registry;
    return Object.hasOwn(r, strategy) ? (r[strategy]?.limits ?? null) : null;
  }

  /** The strategy's limits with those a human tuned for its live version in their place. */
  private limitsInForce(strategy: string): Limits | null {
    const limits = this.limitsOf(strategy);
    if (limits === null) return null;
    const out: Limits = { ...limits };
    // Never above the manifest, whatever a row holds: a tuned value can only tighten.
    for (const [limit, row] of Object.entries(this.tuned(strategy))) {
      if (row === undefined) continue;
      if (limit === "max_orders_per_day") {
        const cap = limits.max_orders_per_day;
        out.max_orders_per_day = Math.min(cap ?? Infinity, Number(row.value));
      } else {
        const l = limit as Exclude<Tunable, "max_orders_per_day">;
        const cap = limits[l];
        if (cap === undefined || compareDecimal(row.value, cap) < 0) out[l] = row.value;
      }
    }
    return out;
  }

  /** The approved manifest's limits of a strategy live by version 2, or null (#72). */
  caps(strategy: string): ManifestLimits | null {
    return this.live(strategy) ? (this.manifest(strategy)?.limits ?? null) : null;
  }

  /** The strategies live by version 2, whose limits a human may tune. */
  tunable(): string[] {
    return Object.keys(this.state.registry).filter((name) => this.caps(name) !== null);
  }

  /** The limits a human tuned for the strategy's live version; another version's never apply. */
  tuned(strategy: string): Partial<Record<Tunable, TunedRow>> {
    const version = this.version(strategy);
    const rows = this.state.tuned[strategy] ?? {};
    return Object.fromEntries(
      Object.entries(rows).filter(([, row]) => row !== undefined && row.manifest === version),
    );
  }

  get limitPos(): number {
    return this.state.limitPos;
  }

  /** Commits tuned limits, and the last limit change settled with them when given. */
  async tune(rows: TunedRow[], limitPos?: number): Promise<void> {
    await this.save({
      tuned: rows,
      ...(limitPos === undefined ? {} : { meta: { limitPos } }),
    });
  }

  private keepTuned(row: TunedRow): void {
    (this.state.tuned[row.strategy] ??= {})[row.limit] = row;
  }

  private acceptedToday(strategy: string): number {
    return this.accepted.get(`${strategy} ${dayOf(this.deps.now())}`) ?? 0;
  }

  /**
   * Whether an item counts toward the orders-per-day cap: an open or a reprice of one. A close,
   * or a reprice of one, only reduces risk and does not (maintainer, #39); a cancel never did.
   */
  private counts(t: Tracked): boolean {
    return this.root(t)?.kind === "open";
  }

  /** Counts each `accepted` receipt of an item that counts, on its receipt's UTC day. */
  private count(receipts: Sealed<ReceiptBody>[]): void {
    for (const r of receipts) {
      if (r.body.status !== "accepted" || r.body.item === undefined) continue;
      const t = this.byId.get(r.body.item);
      if (t === undefined || t.item === null || !this.counts(t)) continue;
      const key = `${t.item.body.strategy} ${r.body.ts.slice(0, 10)}`;
      this.accepted.set(key, (this.accepted.get(key) ?? 0) + 1);
    }
  }

  private async approve(t: Tracked): Promise<void> {
    // The mark may have moved while the item waited.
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
        // A close named under a close request in effect is told once it goes or comes to wait.
        if (this.namesRequestInEffect(t)) {
          this.digestHeld.add(t.id);
          return;
        }
        const a = body.action;
        const parent = a.kind === "open" ? undefined : shortCode(a.parent);
        bot.send(zh.digest(code, body, t.order, parent));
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
      if (m.limitPos !== undefined) this.state.limitPos = m.limitPos;
    }
    for (const strategy of change.untune ?? []) delete this.state.tuned[strategy];
    for (const row of change.tuned ?? []) this.keepTuned(row);
    Object.assign(this.state.nonces, change.nonces);
    for (const r of change.requests ?? []) this.requests.set(requestKey(r), r.item);
    Object.assign(this.state.registry, change.registry);
    for (const [name, entry] of Object.entries(change.registry ?? {})) {
      if (entry?.manifest != null) this.state.approved[name] = entry.manifest;
      else if (entry !== null) delete this.state.approved[name];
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
    if (t.id !== null && !next.matches("awaitingApproval")) {
      // Both are about a close waiting for its approval; one that no longer waits is done here.
      this.digestHeld.delete(t.id);
      this.venueShort.delete(t.id);
    }
    await this.deliver(receipts);
    this.count(receipts);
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
        case "cancel":
          await this.deps.venue.cancel(this.ref(t));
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
    if (this.state.tightenOnly !== null && (action.kind === "open" || action.kind === "reprice")) {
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
    const env = t.item?.body.env;
    const r = await this.deps.venue.place({
      ...this.ref(t),
      // Checked against the strategy's registration: a key of the other environment refuses it.
      ...(env === "demo" || env === "live" ? { env } : {}),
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
        await this.dispatch(t, { type: "NOT_FOUND" });
        break;
      case "failed":
        await this.dispatch(t, { type: "QUERY_FAILED" });
        break;
    }
  }

  /**
   * An order the venue keeps not answering about stays at the venue as far as the signer
   * knows (it still counts, and is asked again every tick), and a human is told once: the key
   * that placed it may be dead at OKX, or a key bound since may not reach it.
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
   * A decision about a registration or a trade key request: its receipt, chained like any
   * other and committed in one transaction with `also`, the change it records.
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
   * Decisions about one request that names several slots (a key binding): one receipt per slot,
   * chained in order and committed in one transaction with `also`.
   */
  async recordAll(fields: DecisionFields[], also: Change = {}): Promise<void> {
    if (this.halted !== null) throw new Error(`signer halted: ${this.halted}`);
    const receipts: Sealed<ReceiptBody>[] = [];
    let head = this.state.head;
    for (const f of fields) {
      const r = this.seal(f, head);
      receipts.push(r);
      head = { seq: r.body.seq, id: r.id };
    }
    await this.save({ ...also, receipts, meta: { ...also.meta, head } });
    await this.deliver(receipts);
  }

  /**
   * Whether any order of the strategy is at the venue or may be: being sent, uncertain, working,
   * being canceled or stuck. Such an order is queried and canceled with the key that placed it.
   */
  ordersAtVenue(strategy: string, slot?: string): number {
    let n = 0;
    for (const t of this.byId.values()) {
      const body = t.item?.body;
      if (body?.strategy !== strategy || !t.state.matches("atVenue")) continue;
      if (slot === undefined || body.slot === slot) n += 1;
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
      | "status"
      | "item"
      | "detail"
      | "fill"
      | "registration"
      | "key_request"
      | "strategy"
      | "slot"
      | "hold_ends"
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

const dayOf = (d: Date) => d.toISOString().slice(0, 10);

/** Neither part can hold a space (contracts/schemas), so the pair reads back unambiguously. */
const requestKey = (r: Pick<UsedRequest, "strategy" | "requestId">) =>
  `${r.strategy} ${r.requestId}`;

/** The request id an item uses. */
function usedRequest(item: Sealed<ItemBody>): UsedRequest | null {
  const { strategy, request_id: requestId } = item.body;
  return requestId === undefined ? null : { strategy, requestId, item: item.id };
}

const STRATEGY = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const claimedStrategy = (body: unknown): string | null => {
  const name = (body as { strategy?: unknown } | null)?.strategy;
  return typeof name === "string" && STRATEGY.test(name) ? name : null;
};

/** A new enable replaces the limits and manifest; a disable drops them with the key. */
function registryChange(d: Decision): Record<string, RegistryEntry> {
  return {
    [d.strategy]:
      d.action === "enable"
        ? {
            publicKey: d.publicKey,
            subaccount: d.subaccount,
            limits: d.limits,
            manifest: d.manifest,
            env: d.env,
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
