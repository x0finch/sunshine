import type { Sealed } from "./codec.ts";
import type { LibraryStatus } from "./contracts.ts";
import type { Assertion } from "./passkey.ts";
import type { Env, ReceiptBody, Side } from "./types.ts";

export interface VenueOrder {
  clOrdId: string;
  subaccount: string;
  /** The trade slot whose key places it (version 2 items); absent for version 1. */
  slot?: string;
  /** The environment the strategy was enabled for: a key of the other one does not place it. */
  env?: Env;
  instrument: string;
  side: Side;
  size: string;
  price: string;
}

export interface OrderRef {
  clOrdId: string;
  subaccount: string;
  slot?: string;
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
  mark(instrument: string, env: Env): Promise<string | null>;
  /**
   * The venue's instrument definition, or null if it cannot be read: cumulative limits then
   * refuse rather than guess.
   */
  contractTerms(instrument: string, env: Env): Promise<ContractTerms | null>;
  /**
   * The position the venue holds on one instrument for the account that `ref` trades from, in
   * contracts: negative when short, "0" when none, null when the venue did not answer (#72).
   */
  position(ref: PositionRef): Promise<string | null>;
}

export interface PositionRef {
  subaccount: string;
  slot?: string;
  instrument: string;
}

export interface ContractTerms {
  /** Coin per contract: contract value times multiplier. */
  size: string;
  /** When the instrument expires; null for one that never does (a swap). */
  expiresAt: Date | null;
}

/** Where a trade key is kept: by subaccount for version 1, by subaccount and slot for 2. */
export const keyName = (subaccount: string, slot?: string | null): string =>
  slot == null ? subaccount : `${subaccount}/${slot}`;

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
  /** Which of these ids a human undid from the console (request_undos, #72). */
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

/** A key library add or remove (library_key.schema.json), as opposed to a key request. */
export const isLibraryRequest = (r: StoredKeyRequest): boolean =>
  (r.body as { type?: unknown } | null)?.type === "library_key";

/** A key binding (key_binding.schema.json): one row per slot it names, sharing its id. */
export const isBindingRequest = (r: StoredKeyRequest): boolean =>
  (r.body as { type?: unknown } | null)?.type === "key_binding";

/**
 * Where the signer reports each key library key it was sent (library_status), one row per key
 * id. Written by the signer alone; it never reads it back.
 */
export interface LibraryStatusStore {
  publishLibraryStatus(status: LibraryStatus): Promise<void>;
}
