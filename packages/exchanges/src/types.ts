import type { Decimal } from "./number.ts";
import type { OrderSummary } from "./summary.ts";

/** A key as it was typed: what its `fields` name. */
export type ExchangeKey = Record<string, string>;
/** Something to ask by GET. */
export interface Query {
  path: string;
  query: Record<string, unknown>;
}
/** An order as the exchange is to get it, not signed yet. */
export interface OrderRequest {
  method: "POST";
  url: string;
  body: string;
}
/** A request with its signature, wherever this exchange wants that. */
export interface Signed {
  url: string;
  headers: Record<string, string>;
}
export interface SignedQuery extends Signed {
  method: "GET";
}
export interface SignedOrderRequest extends Signed {
  method: "POST";
  body: string;
}

/** A key the owner is asked for. What it is called is the exchange's to say: the platform goes by
 * `signing` alone. */
export interface SecretSpec {
  title: `${string} ${string}密钥`;
  /** "auto": the engine keeps it and signs with it whenever something is read, so it may do nothing
   * else. "manual": it never leaves the owner's phone unlocked, and signs only what they confirm. */
  signing: "auto" | "manual";
  /** What the owner types in once. `wrong` is the reason `parseKeyInfo` gives when it is this part
   * that the exchange does not accept, so the form can mark it. */
  fields: readonly { name: string; label: string; wrong: string }[];
}

/** An exchange as request.ts lists it. */
export interface Signer {
  name: string;
  secrets: Record<string, SecretSpec>;
  /** Where a path is, by how it begins. Nothing is ever sent anywhere else. */
  hosts: Record<string, string>;
  /** What a strategy may read: whatever begins so of what anyone may, and one by one what is about the
   * owner's account. */
  publicPaths: readonly string[];
  privatePaths: readonly string[];
  /** What marks a request as one of demo trading. */
  demoHeaders: Record<string, string>;
  /** Seconds a signed order stays valid. */
  signatureSeconds: number;

  /** Asks whose a key is and what it may do. */
  buildKeyInfoQuery(): Query;
  /** What a request says, read from nothing but the request. Null when any of it is not understood:
   * then it is not signed. */
  summarizeOrder(request: OrderRequest): OrderSummary | null;
  signOrder(request: OrderRequest, key: ExchangeKey, at: string): Promise<SignedOrderRequest>;
  signQuery(query: Query, key: ExchangeKey, at: string): Promise<SignedQuery>;
  /** The id of the key that signed; null unless it is exactly this request, signed for this moment.
   * Whether the signature itself is right only the exchange can tell. */
  readSigner(what: OrderRequest | Query, signed: unknown, at: string): string | null;
}

/** What a strategy wants. What an order holds is the exchange's own to say. */
export interface Intent {
  kind: "open" | "close";
  /** As the strategy wrote it. */
  order: Record<string, unknown>;
}
/** The answers to the queries before an order, by the same names. */
export type PreTradeData = Record<string, unknown>;
export type SubmitResult =
  | { kind: "accepted" }
  | { kind: "refused"; reason: string }
  | { kind: "expired"; reason: string }
  | { kind: "unknown"; reason: string };
export type OrderStatus =
  | { kind: "filled"; price: string; size: string }
  | { kind: "canceled" }
  | { kind: "live" }
  | { kind: "notFound" }
  | { kind: "unknown" };
export type KeyInfo =
  | {
      kind: "known";
      account: string;
      main: boolean;
      can: string[];
      bound: boolean;
      label: string;
    }
  | { kind: "refused"; reason: string }
  | { kind: "unknown"; reason: string };

/** The rest of an exchange, as trading.ts lists it. build… writes what is to be sent, parse… reads what
 * came back. */
export interface Trader {
  /** Days without use after which it stops a trade key that is bound to no IP. */
  idleDays: number;

  buildPreTradeQueries(intent: Intent): Record<string, Query>;
  /** Throws Refused when the exchange would not take it exactly as it is meant; nothing is rounded. */
  buildOrderRequest(intent: Intent, orderId: string, data: PreTradeData): OrderRequest;
  /** What the order comes to by the size of a contract, which the request does not say. */
  estimateOrder(request: OrderRequest, data: PreTradeData): [label: string, words: string][];

  parseSubmitResult(answer: unknown): SubmitResult;
  buildOrderStatusQuery(request: OrderRequest): Query;
  parseOrderStatus(answer: unknown): OrderStatus;

  /** The signed size it adds to what is held. */
  calculatePositionChange(request: OrderRequest): Decimal;
  buildPositionQuery(request: OrderRequest): Query;
  /** What is held of what this order trades; null when the answer does not say. */
  parsePosition(request: OrderRequest, answer: unknown): Decimal | null;

  parseKeyInfo(answer: unknown): KeyInfo;
  /** What an answer holds. Throws Refused when it says that something went wrong, so that nobody takes
   * a failure for an empty account. */
  parseRead(answer: unknown): unknown[];
}
