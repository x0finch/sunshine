import type { Sealed } from "../../src/codec.ts";
import type { Local, LocalState } from "../../src/local.ts";
import type {
  ItemStore,
  OrderRef,
  PlaceResult,
  QueryResult,
  StoredApproval,
  StoredItem,
  StoredRegistration,
  Venue,
  VenueOrder,
} from "../../src/ports.ts";
import type { Assertion } from "../../src/passkey.ts";
import type { ReceiptBody } from "../../src/types.ts";

export class MemoryStore implements ItemStore {
  items: StoredItem[] = [];
  approvals: StoredApproval[] = [];
  receiptRows: Sealed<ReceiptBody>[] = [];
  registrations: StoredRegistration[] = [];

  addItem(record: unknown): void {
    this.items.push({ pos: this.items.length + 1, record: structuredClone(record) });
  }
  addApproval(item: string, assertion: Assertion): void {
    this.approvals.push({ pos: this.approvals.length + 1, item, assertion });
  }
  async itemsAfter(pos: number) {
    return this.items.filter((i) => i.pos > pos);
  }
  async approvalsAfter(pos: number) {
    return this.approvals.filter((a) => a.pos > pos);
  }
  addRegistration(id: string, body: unknown, assertion: Assertion): void {
    this.registrations.push({ pos: this.registrations.length + 1, id, body, assertion });
  }
  async registrationsAfter(pos: number) {
    return this.registrations.filter((r) => r.pos > pos);
  }
  async receipts() {
    return structuredClone(this.receiptRows);
  }
  async appendReceipt(r: Sealed<ReceiptBody>) {
    this.receiptRows.push(structuredClone(r));
  }
  statuses(item: string): string[] {
    return this.receiptRows.filter((r) => r.body.item === item).map((r) => r.body.status);
  }
}

export class MemoryLocal implements Local {
  state: LocalState | null = null;
  load() {
    return this.state && structuredClone(this.state);
  }
  save(state: LocalState) {
    this.state = structuredClone(state);
  }
}

interface FakeOrder extends VenueOrder {
  venueOrderId: string;
  live: boolean;
  filled: string;
}

export class FakeVenue implements Venue {
  orders = new Map<string, FakeOrder>();
  marks = new Map<string, string>();
  calls: string[] = [];
  /** How the next place call behaves. */
  nextPlace: "ok" | "refuse" | "lost-after-create" | "lost-before-create" = "ok";

  async place(o: VenueOrder): Promise<PlaceResult> {
    this.calls.push(`place ${o.clOrdId} ${o.side} ${o.size}@${o.price}`);
    const mode = this.nextPlace;
    this.nextPlace = "ok";
    if (mode === "refuse") return { kind: "refused", reason: "51008 insufficient balance" };
    if (mode === "lost-before-create") return { kind: "unknown" };
    if (this.orders.get(o.clOrdId)?.live)
      return { kind: "refused", reason: "51016 duplicate clOrdId" };
    const venueOrderId = String(this.orders.size + 1);
    this.orders.set(o.clOrdId, { ...o, venueOrderId, live: true, filled: "0" });
    return mode === "lost-after-create" ? { kind: "unknown" } : { kind: "sent", venueOrderId };
  }
  async query(ref: OrderRef): Promise<QueryResult> {
    this.calls.push(`query ${ref.clOrdId}`);
    const o = this.orders.get(ref.clOrdId);
    if (o === undefined) return { kind: "absent" };
    const avgPrice = o.filled === "0" ? null : o.price;
    return o.live
      ? { kind: "live", venueOrderId: o.venueOrderId, filled: o.filled, avgPrice }
      : { kind: "done", filled: o.filled, avgPrice };
  }
  async cancel(ref: OrderRef): Promise<void> {
    this.calls.push(`cancel ${ref.clOrdId}`);
    const o = this.orders.get(ref.clOrdId);
    if (o) o.live = false;
  }
  async mark(instrument: string) {
    return this.marks.get(instrument) ?? null;
  }
  fill(clOrdId: string, filled: string, done: boolean): void {
    const o = this.orders.get(clOrdId);
    if (!o) throw new Error(`no order ${clOrdId}`);
    o.filled = filled;
    if (done) o.live = false;
  }
  placed(): string[] {
    return this.calls.filter((c) => c.startsWith("place"));
  }
}
