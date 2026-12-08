// The signer's loop: read items and approvals, check them, run each through the order machine,
// act at the venue and write receipts. Crash-only: any failure to write a receipt ends the
// process, and a restart rebuilds from the receipt chain and local storage.
import type { KeyObject } from "node:crypto";
import { createPublicKey } from "node:crypto";
import { transition } from "xstate";
import type { SnapshotFrom } from "xstate";
import { ChainBroken, verifyChain } from "./chain.ts";
import { checkItem } from "./checks.ts";
import type { Parent } from "./checks.ts";
import { GENESIS, clientOrderId, publicKeyFromHex, seal } from "./codec.ts";
import type { Sealed } from "./codec.ts";
import { emptyState } from "./local.ts";
import type { Local, LocalState } from "./local.ts";
import { orderMachine } from "./order.ts";
import type { OrderEvent, ReceiptStatus } from "./order.ts";
import { verifyApproval } from "./passkey.ts";
import type { PasskeyConfig } from "./passkey.ts";
import type {
  Alerts,
  ItemStore,
  OrderRef,
  QueryResult,
  StoredItem,
  StoredRegistration,
  Venue,
} from "./ports.ts";
import { checkRegistration } from "./registration.ts";
import { checkOrder } from "./rules.ts";
import type { Rules } from "./rules.ts";
import { isItem } from "./schema.ts";
import type { Env, ItemBody, Order, ReceiptBody } from "./types.ts";

type Snapshot = SnapshotFrom<typeof orderMachine>;

interface Tracked {
  item: Sealed<ItemBody>;
  state: Snapshot;
  /** The order this item puts at the venue; null for a cancel. */
  order: Order | null;
}

export interface StrategyConfig {
  publicKey: KeyObject;
  subaccount: string;
}

export interface SignerDeps {
  store: ItemStore;
  venue: Venue;
  local: Local;
  alerts: Alerts;
  receiptKey: KeyObject;
  env: Env;
  strategies: ReadonlyMap<string, StrategyConfig>;
  passkey: PasskeyConfig;
  rules: Rules;
  now: () => Date;
}

const FINAL: ReadonlySet<string> = new Set(["filled", "canceled", "rejected", "expired", "voided"]);

const isoSeconds = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

export class Signer {
  private state: LocalState = emptyState();
  private readonly tracked = new Map<string, Tracked>();
  private itemPos = 0;
  private approvalPos = 0;
  /** Set when the receipt chain does not match: the signer then acts on nothing. */
  halted: string | null = null;

  private readonly deps: SignerDeps;

  constructor(deps: SignerDeps) {
    this.deps = deps;
  }

  get tightenOnly(): string | null {
    return this.state.tightenOnly;
  }

  statusOf(itemId: string): unknown {
    return this.tracked.get(itemId)?.state.value;
  }

  async start(): Promise<void> {
    const { store, local, alerts, receiptKey } = this.deps;
    const receipts = await store.receipts();
    const saved = local.load();
    let lost = false;
    if (saved === null && receipts.length > 0) {
      lost = true;
      this.state = { ...emptyState(), tightenOnly: "local storage was lost" };
      alerts.alert("signer local storage was lost: tighten-only until a human resumes");
    } else {
      this.state = saved ?? emptyState();
    }
    try {
      this.state.head = verifyChain(receipts, createPublicKey(receiptKey), this.state.head);
    } catch (error) {
      if (!(error instanceof ChainBroken)) throw error;
      this.halted = error.message;
      this.state.tightenOnly = `receipt chain broken: ${error.message}`;
      local.save(this.state);
      alerts.alert(`receipt chain broken, signer halted: ${error.message}`);
      return;
    }
    local.save(this.state);
    await this.restore(receipts, lost);
  }

  /** Rebuild every item's state from its last receipt. */
  private async restore(receipts: Sealed<ReceiptBody>[], lost: boolean): Promise<void> {
    const last = new Map<string, ReceiptBody>();
    for (const r of receipts) if (r.body.item !== undefined) last.set(r.body.item, r.body);
    const stored = await this.deps.store.itemsAfter(0);
    const resume: string[] = [];
    for (const s of stored) {
      this.itemPos = Math.max(this.itemPos, s.pos);
      if (!isItem(s.record)) continue;
      const item = s.record;
      if (lost) {
        const n = this.state.nonces[item.body.strategy] ?? 0;
        this.state.nonces[item.body.strategy] = Math.max(n, item.body.nonce + 1);
      }
      if (this.tracked.has(item.id)) continue;
      const receipt = last.get(item.id);
      if (receipt === undefined) {
        if (this.state.waiting.includes(item.id)) this.track(item, "awaitingApproval");
        else await this.handleNew(s);
        continue;
      }
      const filled = receipt.fill?.size ?? "0";
      const avgPrice = receipt.fill?.avg_price ?? null;
      const status = receipt.status;
      if (FINAL.has(status)) {
        this.track(item, status, filled, avgPrice);
      } else if (status === "accepted") {
        const placing = this.state.placing.includes(item.id);
        this.track(item, { atVenue: placing ? "uncertain" : "sending" }, filled, avgPrice, 1);
        resume.push(item.id);
      } else {
        this.track(item, { atVenue: "working" }, filled, avgPrice, 1);
        resume.push(item.id);
      }
    }
    if (lost) this.deps.local.save(this.state);
    for (const id of resume) {
      const t = this.get(id);
      if (t.state.matches({ atVenue: "sending" })) await this.place(id);
      else await this.query(id);
    }
  }

  private track(
    item: Sealed<ItemBody>,
    value: string | Record<string, string>,
    filled = "0",
    avgPrice: string | null = null,
    attempts = 0,
  ): Tracked {
    const state = orderMachine.resolveState({
      value,
      context: { item: item.id, venueOrderId: null, filled, avgPrice, attempts },
    });
    const t: Tracked = { item, state, order: this.effectiveOrder(item) };
    this.tracked.set(item.id, t);
    return t;
  }

  private get(id: string): Tracked {
    const t = this.tracked.get(id);
    if (t === undefined) throw new Error(`item ${id} is not tracked`);
    return t;
  }

  private effectiveOrder(item: Sealed<ItemBody>): Order | null {
    const a = item.body.action;
    if (a.kind === "open" || a.kind === "close") return a.order;
    if (a.kind === "cancel") return null;
    const parent = this.tracked.get(a.parent)?.order;
    if (parent === undefined || parent === null) return null;
    return { ...parent, price: a.price };
  }

  private parent(id: string): Parent | undefined {
    const t = this.tracked.get(id);
    if (t === undefined || t.order === null) return undefined;
    const s = t.state;
    return {
      strategy: t.item.body.strategy,
      approved: !(["awaitingApproval", "rejected", "expired", "voided"] as const).some((v) =>
        s.matches(v),
      ),
      live: s.matches({ atVenue: "working" }),
      filled: s.context.filled,
      side: t.order.side,
    };
  }

  private ref(t: Tracked): OrderRef {
    if (t.order === null) throw new Error("a cancel has no order of its own");
    return {
      clOrdId: clientOrderId(t.item.id),
      subaccount: t.item.body.subaccount,
      instrument: t.order.instrument,
    };
  }

  /** A registered strategy's key and subaccount: a human's latest decision, else the config. */
  registration(name: string): StrategyConfig | undefined {
    const registry = this.state.registry;
    if (!Object.hasOwn(registry, name)) return this.deps.strategies.get(name);
    const r = registry[name];
    return r == null
      ? undefined
      : { publicKey: publicKeyFromHex(r.publicKey), subaccount: r.subaccount };
  }

  private async registrations(): Promise<void> {
    for (const r of await this.deps.store.registrationsAfter(this.state.registrationPos)) {
      this.state.registrationPos = r.pos;
      this.deps.local.save(this.state);
      this.deps.alerts.alert(`registration ${r.id.slice(0, 12)}: ${await this.register(r)}`);
    }
  }

  private async register(r: StoredRegistration): Promise<string> {
    const check = await checkRegistration(r, this.deps.passkey, this.deps.now());
    if (!check.ok) return `refused: ${check.reason}`;
    const { action, strategy, subaccount, item_public_key: publicKey } = check.body;
    if (action === "enable") {
      this.state.registry[strategy] = { publicKey, subaccount };
      this.deps.local.save(this.state);
      return `${strategy} is live on ${subaccount}`;
    }
    this.state.registry[strategy] = null;
    this.deps.local.save(this.state);
    await this.takeOff(strategy);
    return `${strategy} is off`;
  }

  /** Nothing of an offline strategy stays at the venue or waits for approval. */
  private async takeOff(strategy: string): Promise<void> {
    for (const t of [...this.tracked.values()]) {
      if (t.item.body.strategy !== strategy) continue;
      if (t.state.matches("awaitingApproval")) {
        this.unwait(t.item.id);
        await this.dispatch(t.item.id, { type: "DECLINE", reason: "strategy taken offline" });
      } else if (t.state.matches({ atVenue: "working" }) && t.order !== null) {
        await this.deps.venue.cancel(this.ref(t));
        await this.query(t.item.id);
      }
    }
  }

  async tick(): Promise<void> {
    if (this.halted !== null) return;
    await this.registrations();
    for (const s of await this.deps.store.itemsAfter(this.itemPos)) {
      this.itemPos = Math.max(this.itemPos, s.pos);
      await this.handleNew(s);
    }
    for (const a of await this.deps.store.approvalsAfter(this.approvalPos)) {
      this.approvalPos = Math.max(this.approvalPos, a.pos);
      const t = this.tracked.get(a.item);
      if (t === undefined || !t.state.matches("awaitingApproval")) continue;
      if (!(await verifyApproval(a.item, a.assertion, this.deps.passkey))) {
        this.deps.alerts.alert(`approval for ${a.item} failed verification`);
        continue;
      }
      await this.approve(t);
    }
    const now = this.deps.now().getTime();
    for (const t of [...this.tracked.values()]) {
      if (t.state.matches("awaitingApproval") && Date.parse(t.item.body.expires_at) <= now) {
        this.unwait(t.item.id);
        await this.dispatch(t.item.id, { type: "EXPIRE" });
      } else if (t.state.matches({ atVenue: "working" }) || t.state.matches({ atVenue: "stuck" })) {
        await this.query(t.item.id);
      }
    }
  }

  private async handleNew(s: StoredItem): Promise<void> {
    const record = s.record as { id?: unknown };
    const id = typeof record.id === "string" && /^[0-9a-f]{64}$/.test(record.id) ? record.id : null;
    if (id !== null && this.tracked.has(id)) return;
    const result = checkItem(s.record, {
      env: this.deps.env,
      now: this.deps.now(),
      registration: (name) => {
        const c = this.registration(name);
        return c && { ...c, nextNonce: this.state.nonces[name] ?? 0 };
      },
      parent: (pid) => this.parent(pid),
    });
    if (!result.ok) {
      // Without an id there is nothing a receipt could refer to.
      if (id !== null) await this.writeReceipt("rejected", id, result.reason);
      return;
    }
    const item = result.item;
    this.state.nonces[item.body.strategy] = item.body.nonce + 1;
    const t = this.track(item, "awaitingApproval");
    const kind = item.body.action.kind;
    const refusal = await this.refusal(t);
    if (refusal !== null) {
      this.deps.local.save(this.state);
      await this.dispatch(item.id, { type: "DECLINE", reason: refusal });
      return;
    }
    this.state.waiting.push(item.id);
    this.deps.local.save(this.state);
    // Cancelling only reduces risk, so it needs no one's approval.
    if (kind === "cancel") await this.approve(t);
  }

  /** Why the signer's own rules refuse this item now, or null. */
  private async refusal(t: Tracked): Promise<string | null> {
    const kind = t.item.body.action.kind;
    if (this.state.tightenOnly !== null && (kind === "open" || kind === "reprice")) {
      return `tighten-only: ${this.state.tightenOnly}`;
    }
    if (t.order === null) return kind === "cancel" ? null : "parent order is unknown";
    return checkOrder(t.order, await this.deps.venue.mark(t.order.instrument), this.deps.rules);
  }

  private async approve(t: Tracked): Promise<void> {
    this.unwait(t.item.id);
    // The mark may have moved while the item waited.
    const refusal = await this.refusal(t);
    await this.dispatch(
      t.item.id,
      refusal === null ? { type: "APPROVE" } : { type: "DECLINE", reason: refusal },
    );
  }

  private unwait(id: string): void {
    this.state.waiting = this.state.waiting.filter((w) => w !== id);
    this.deps.local.save(this.state);
  }

  private async dispatch(id: string, event: OrderEvent): Promise<void> {
    const t = this.get(id);
    const [next, actions] = transition(orderMachine, t.state, event);
    t.state = next;
    for (const action of actions) {
      const params = action.params as { status?: ReceiptStatus; detail?: string; message?: string };
      switch (action.type) {
        case "receipt":
          await this.writeReceipt(params.status as ReceiptStatus, id, params.detail);
          break;
        case "place":
          await this.place(id);
          break;
        case "query":
          await this.query(id);
          break;
        case "cancel":
          await this.deps.venue.cancel(this.ref(t));
          break;
        case "alert":
          this.deps.alerts.alert(`${id}: ${params.message}`);
          break;
      }
    }
  }

  private async place(id: string): Promise<void> {
    const t = this.get(id);
    const action = t.item.body.action;
    if (action.kind === "cancel") {
      await this.deps.venue.cancel(this.ref(this.get(action.parent)));
      await this.dispatch(id, { type: "DONE", filled: "0", avgPrice: null });
      return;
    }
    if (action.kind === "reprice") {
      // One live order at a time: the old one must be gone before the new one goes out.
      const parent = this.get(action.parent);
      await this.deps.venue.cancel(this.ref(parent));
      const q = await this.deps.venue.query(this.ref(parent));
      if (q.kind !== "done") {
        await this.dispatch(id, { type: "SEND_REFUSED", reason: "parent order is still live" });
        return;
      }
      await this.dispatch(parent.item.id, { type: "DONE", filled: q.filled, avgPrice: q.avgPrice });
      const left = subtract(parent.order?.size ?? "0", q.filled);
      if (left === "0") {
        await this.dispatch(id, { type: "SEND_REFUSED", reason: "parent order filled" });
        return;
      }
      if (t.order !== null) t.order = { ...t.order, size: left };
    }
    if (t.order === null) throw new Error(`item ${id} has no order`);
    this.state.placing.push(id);
    this.deps.local.save(this.state);
    const r = await this.deps.venue.place({
      ...this.ref(t),
      side: t.order.side,
      size: t.order.size,
      price: t.order.price,
    });
    if (r.kind === "unknown") {
      await this.dispatch(id, { type: "SEND_UNKNOWN" });
      return;
    }
    this.unplace(id);
    await this.dispatch(
      id,
      r.kind === "sent"
        ? { type: "SENT", venueOrderId: r.venueOrderId }
        : { type: "SEND_REFUSED", reason: r.reason },
    );
  }

  private unplace(id: string): void {
    this.state.placing = this.state.placing.filter((p) => p !== id);
    this.deps.local.save(this.state);
  }

  private async query(id: string): Promise<void> {
    const t = this.get(id);
    const q: QueryResult = await this.deps.venue.query(this.ref(t));
    if (q.kind !== "failed") this.unplace(id);
    switch (q.kind) {
      case "live":
        if (t.state.matches({ atVenue: "working" })) {
          if (q.filled !== t.state.context.filled && q.avgPrice !== null) {
            await this.dispatch(id, {
              type: "PARTIAL_FILL",
              filled: q.filled,
              avgPrice: q.avgPrice,
            });
          }
        } else {
          await this.dispatch(id, { type: "LIVE", venueOrderId: q.venueOrderId });
        }
        break;
      case "done":
        await this.dispatch(id, { type: "DONE", filled: q.filled, avgPrice: q.avgPrice });
        break;
      case "absent":
        await this.dispatch(id, { type: "NOT_FOUND" });
        break;
      case "failed":
        await this.dispatch(id, { type: "QUERY_FAILED" });
        break;
    }
  }

  private async writeReceipt(status: ReceiptStatus, item: string, detail?: string): Promise<void> {
    const ctx = this.tracked.get(item)?.state.context;
    const fill =
      (status === "filled" || status === "working") && ctx?.avgPrice != null
        ? { fill: { size: ctx.filled, avg_price: ctx.avgPrice } }
        : {};
    await this.append({
      status,
      item,
      ...(detail === undefined ? {} : { detail: detail.slice(0, 500) }),
      ...fill,
    });
  }

  /** The daily signed chain head, forwarded to Telegram for an outside record. */
  async writeChainHead(): Promise<void> {
    if (this.halted === null) await this.append({ status: "chain_head" });
  }

  private async append(
    fields: Pick<ReceiptBody, "status" | "item" | "detail" | "fill">,
  ): Promise<void> {
    const head = this.state.head;
    const body: ReceiptBody = {
      version: 1,
      type: "receipt",
      seq: head === null ? 0 : head.seq + 1,
      prev: head === null ? GENESIS : head.id,
      ts: isoSeconds(this.deps.now()),
      ...fields,
    };
    const sealed = seal(body, this.deps.receiptKey);
    await this.deps.store.appendReceipt(sealed);
    this.state.head = { seq: body.seq, id: sealed.id };
    this.deps.local.save(this.state);
  }
}

/** a - b for schema decimals with a >= b. */
function subtract(a: string, b: string): string {
  const scale = Math.max(a.split(".")[1]?.length ?? 0, b.split(".")[1]?.length ?? 0);
  const toInt = (s: string) => {
    const [i = "0", f = ""] = s.split(".");
    return BigInt(i + f.padEnd(scale, "0"));
  };
  const r = (toInt(a) - toInt(b)).toString().padStart(scale + 1, "0");
  const whole = scale === 0 ? r : `${r.slice(0, -scale)}.${r.slice(-scale)}`;
  return whole.includes(".") ? whole.replace(/\.?0+$/, "") : whole;
}
