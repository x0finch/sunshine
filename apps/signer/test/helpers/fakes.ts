import type { Sealed } from "../../src/codec.ts";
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
import { signedSum } from "../../src/okx.ts";
import type { ReceiptBody } from "../../src/types.ts";

export class MemoryStore implements ItemStore {
  items: StoredItem[] = [];
  approvals: StoredApproval[] = [];
  receiptRows: Sealed<ReceiptBody>[] = [];
  registrations: StoredRegistration[] = [];
  undos = new Set<string>();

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
  /** The console's undo button (#72): one row in request_undos. */
  addUndo(id: string): void {
    this.undos.add(id);
  }
  async undone(ids: string[]) {
    return new Set(ids.filter((id) => this.undos.has(id)));
  }
  statuses(item: string): string[] {
    return this.receiptRows.filter((r) => r.body.item === item).map((r) => r.body.status);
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
  /** Coin per contract by instrument, as the venue's instrument definition gives it. */
  sizes = new Map<string, string>();
  expiries = new Map<string, Date>();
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
  async contractTerms(instrument: string) {
    const size = this.sizes.get(instrument);
    return size === undefined ? null : { size, expiresAt: this.expiries.get(instrument) ?? null };
  }
  fill(clOrdId: string, filled: string, done: boolean): void {
    const o = this.orders.get(clOrdId);
    if (!o) throw new Error(`no order ${clOrdId}`);
    o.filled = filled;
    if (done) o.live = false;
  }
  /** Positions the venue reports, by instrument, over what the fills here make. */
  positions = new Map<string, string | null>();
  async position(ref: { instrument: string }): Promise<string | null> {
    this.calls.push(`position ${ref.instrument}`);
    if (this.positions.has(ref.instrument)) return this.positions.get(ref.instrument) ?? null;
    return signedSum(
      [...this.orders.values()]
        .filter((o) => o.instrument === ref.instrument && o.filled !== "0")
        .map((o) => (o.side === "sell" ? `-${o.filled}` : o.filled)),
    );
  }
  placed(): string[] {
    return this.calls.filter((c) => c.startsWith("place"));
  }
}

/** Telegram's Bot API as the signer's bot meets it: records every call, answers like the API. */
export class FakeTelegram {
  readonly calls: { method: string; params: Record<string, unknown> }[] = [];
  updates: unknown[] = [];
  /** "throw": every call fails; "hang": every call never answers. Polling is not affected. */
  mode: "ok" | "throw" | "hang" = "ok";
  private nextId = 0;
  private nextUpdate = 0;

  readonly transport = async (method: string, params: Record<string, unknown>) => {
    if (method === "getUpdates") {
      const updates = this.updates;
      this.updates = [];
      return updates;
    }
    this.calls.push({ method, params });
    if (this.mode === "throw") throw new Error("api.telegram.org unreachable");
    if (this.mode === "hang") return new Promise<never>(() => {});
    if (method === "sendMessage") return { message_id: ++this.nextId };
    return true;
  };

  /** Texts of new messages, in order. */
  sent(): string[] {
    return this.calls.filter((c) => c.method === "sendMessage").map((c) => String(c.params.text));
  }

  /** Edits: the message they change and its new text. */
  edits(): { messageId: unknown; text: string }[] {
    return this.calls
      .filter((c) => c.method === "editMessageText")
      .map((c) => ({ messageId: c.params.message_id, text: String(c.params.text) }));
  }

  answers(): string[] {
    return this.calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => String(c.params.text));
  }

  /** The buttons of the message with this id, as sent. */
  buttons(messageId: number): { text: string; callback_data: string }[] {
    const sent = this.calls.filter((c) => c.method === "sendMessage")[messageId - 1];
    const markup = sent?.params.reply_markup as
      | { inline_keyboard: { text: string; callback_data: string }[][] }
      | undefined;
    return markup?.inline_keyboard.flat() ?? [];
  }

  /** A human pressing a button: callback data as the bot put it on the message. */
  press(data: string, from: { chat: number; user: number }): void {
    this.nextUpdate += 1;
    this.updates.push({
      update_id: this.nextUpdate,
      callback_query: {
        id: `cb${this.nextUpdate}`,
        data,
        from: { id: from.user },
        message: { chat: { id: from.chat } },
      },
    });
  }

  /** Someone typing into the chat. */
  type(text: string, from: { chat: number; user: number }): void {
    this.nextUpdate += 1;
    this.updates.push({
      update_id: this.nextUpdate,
      message: { text, chat: { id: from.chat }, from: { id: from.user } },
    });
  }
}

/**
 * A test's fake OKX as OKX treats demo trading keys: a private call without the demo header
 * gets 50101 ("APIKey does not match current environment"). The signer asks live first, so its
 * keys come out as demo keys, as every key was before strategies chose their environment.
 */
export function demoKeys(opts: { demo?: boolean; fetch?: typeof fetch; baseUrl?: string }): {
  fetch?: typeof fetch;
  baseUrl?: string;
} {
  const { demo: _ignored, fetch: inner, ...rest } = opts;
  if (inner === undefined) return rest;
  const wrapped = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const open = path.startsWith("/api/v5/public/") || path.startsWith("/api/v5/market/");
    if (!open && headers["x-simulated-trading"] !== "1") {
      const body = { code: "50101", msg: "APIKey does not match current environment.", data: [] };
      return new Response(JSON.stringify(body));
    }
    return inner(url, init);
  }) as typeof fetch;
  return { ...rest, fetch: wrapped };
}
