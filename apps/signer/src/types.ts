// Mirrors contracts/schemas. ajv validates every record read from the item store against the
// schema before these types are trusted.
/** demo: OKX demo trading; live: real funds. */
export type Env = "demo" | "live";
/** What an item may name: preview and release only on items written before 2026-12-11. */
export type ItemEnv = Env | "preview" | "release";
export type Side = "buy" | "sell";

export interface Order {
  instrument: string;
  side: Side;
  size: string;
  price: string;
}

export type Action =
  | { kind: "open"; order: Order }
  | { kind: "reprice"; parent: string; price: string; close_request?: string }
  | { kind: "close"; parent: string; order: Order; close_request?: string }
  | { kind: "cancel"; parent: string };

export interface ItemBody {
  [key: string]: unknown;
  /** 2 adds `slot` and `request_id`: a strategy registered by a manifest sends only version 2. */
  version: 1 | 2;
  type: "item";
  strategy: string;
  slot?: string;
  /** The request this item answers; a strategy uses each once. */
  request_id?: string;
  nonce: number;
  expires_at: string;
  env: ItemEnv;
  subaccount: string;
  action: Action;
}

export type ReceiptStatus =
  | "accepted"
  | "rejected"
  | "sent"
  | "working"
  | "filled"
  | "canceled"
  | "expired"
  | "voided"
  | DecisionStatus
  | "chain_head";

/** What the signer decided about a strategy registration or a trade key request. */
export type DecisionStatus = "held" | "applied" | "undone" | "refused";

/** A decision receipt's own fields: what it is about, never anything of a key. */
export type DecisionFields = {
  status: DecisionStatus;
  strategy: string;
  detail?: string;
  /** When the hold ends, for `held`. */
  hold_ends?: string;
} & ({ registration: string } | { key_request: string; slot: string });

export interface ReceiptBody {
  [key: string]: unknown;
  version: 1;
  type: "receipt";
  seq: number;
  prev: string;
  ts: string;
  status: ReceiptStatus;
  item?: string;
  detail?: string;
  fill?: { size: string; avg_price: string };
  registration?: string;
  key_request?: string;
  strategy?: string;
  slot?: string;
  hold_ends?: string;
}
