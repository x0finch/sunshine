// Mirrors contracts/schemas. ajv validates every record read from the item store against the
// schema before these types are trusted.
/** demo: OKX demo trading; live: real funds. */
export type Env = "demo" | "live";
export type Side = "buy" | "sell";

export interface Order {
  instrument: string;
  side: Side;
  size: string;
  price: string;
}

export type Action =
  | { kind: "open"; order: Order }
  | { kind: "reprice"; parent: string; price: string }
  | { kind: "close"; order: Order }
  | { kind: "cancel"; parent: string };

/** An item, version 3 (item.v3.schema.json); versions 1 and 2 are retired. */
export interface ItemBody {
  [key: string]: unknown;
  version: 3;
  type: "item";
  strategy: string;
  /** The request this item answers; a strategy uses each once. */
  request_id: string;
  nonce: number;
  expires_at: string;
  env: Env;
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

/** What the signer decided about a strategy registration. */
export type DecisionStatus = "held" | "applied" | "undone" | "refused";

/** A decision receipt's own fields: what it is about, never anything of a key. */
export interface DecisionFields {
  status: DecisionStatus;
  strategy: string;
  registration: string;
  detail?: string;
  /** When the hold ends, for `held`. */
  hold_ends?: string;
}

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
  /** Retired: a decision about a trade key request or key binding, kept in old chains. */
  key_request?: string;
  strategy?: string;
  slot?: string;
  hold_ends?: string;
}
