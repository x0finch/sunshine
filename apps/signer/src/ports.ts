import type { Sealed } from "./codec.ts";
import type { LibraryStatus } from "./contracts.ts";
import type { Assertion } from "./passkey.ts";
import type { Env, ReceiptBody, Side } from "./types.ts";

/** An order, placed with the trade key of the strategy it names. */
export interface VenueOrder {
  clOrdId: string;
  strategy: string;
  /** The environment the strategy was enabled for: a key of the other one does not place it. */
  env: Env;
  instrument: string;
  side: Side;
  size: string;
  price: string;
}

export interface OrderRef {
  clOrdId: string;
  strategy: string;
  instrument: string;
}

export type PlaceResult =
  | { kind: "sent"; venueOrderId: string }
  | { kind: "refused"; reason: string }
  // Timed out or the connection dropped: the order may exist.
  | { kind: "unknown" };

export type QueryResult =
  | { kind: "live"; venueOrderId: string; filled: string; avgPrice: string | null }
  | { kind: "done"; filled: string; avgPrice: string | null }
  | { kind: "absent" }
  | { kind: "failed" };

export interface Venue {
  place(order: VenueOrder): Promise<PlaceResult>;
  query(ref: OrderRef): Promise<QueryResult>;
  cancel(ref: OrderRef): Promise<void>;
  /**
   * The position the venue holds on one instrument in the subaccount the strategy's trade key
   * belongs to, in contracts: negative when short, "0" when none, null when the venue did not
   * answer.
   */
  position(ref: PositionRef): Promise<string | null>;
  /**
   * Whether the strategy's trade key may only query and cancel: the venue refused it on a
   * re-check. An item that would place is then refused before a human is asked to approve it.
   */
  restricted?(strategy: string): boolean;
}

export interface PositionRef {
  strategy: string;
  instrument: string;
}

export interface StoredItem {
  pos: number;
  record: unknown;
}

export interface StoredApproval {
  pos: number;
  item: string;
  assertion: Assertion;
}

export interface StoredRegistration {
  pos: number;
  id: string;
  body: unknown;
  assertion: Assertion;
}

/** The item store as the signer sees it: it reads items and approvals and appends receipts. */
export interface ItemStore {
  itemsAfter(pos: number): Promise<StoredItem[]>;
  approvalsAfter(pos: number): Promise<StoredApproval[]>;
  registrationsAfter(pos: number): Promise<StoredRegistration[]>;
  receipts(): Promise<Sealed<ReceiptBody>[]>;
  appendReceipt(receipt: Sealed<ReceiptBody>): Promise<void>;
  /** Which of these ids a human undid from the console (request_undos). */
  undone(ids: string[]): Promise<Set<string>>;
}

export interface Alerts {
  alert(message: string): void;
}

export interface StoredKeyRequest {
  pos: number;
  id: string;
  role: string;
  body: unknown;
  envelope: unknown;
  assertion: Assertion;
}

/** This recipient's share of key requests; it deletes each once handled. */
export interface KeyRequestStore {
  keyRequests(): Promise<StoredKeyRequest[]>;
  deleteKeyRequest(pos: number): Promise<void>;
}

/** A key library add or remove (library_key.schema.json); rows of any other kind are retired. */
export const isLibraryRequest = (r: StoredKeyRequest): boolean =>
  (r.body as { type?: unknown } | null)?.type === "library_key";

/**
 * Where the signer reports each key library key it was sent (library_status), one row per key
 * id. Written by the signer alone; it never reads it back.
 */
export interface LibraryStatusStore {
  publishLibraryStatus(status: LibraryStatus): Promise<void>;
}
