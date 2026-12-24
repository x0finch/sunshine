// What the phone and the engine both know of an exchange: where it is, how a request to it is signed
// and what a request says. What only the engine does with one is in apps/engine/src/exchange.ts.
import { okx } from "./okx.ts";
import type { ShownOrder } from "./records.ts";
import { titleOf, type OrderSummary } from "./summary.ts";

/** A key as it was typed: what `keyFields` names. */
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

export interface ExchangeBasics {
  name: string;
  /** What the owner types in once. */
  keyFields: { name: string; label: string }[];
  /** Where a path is, by how it begins. Nothing is ever sent anywhere else. */
  hosts: Record<string, string>;
  /** Path prefixes a strategy may read: what anyone may, and what is about the owner's account. */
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

/** The exchanges built into the platform. */
export const EXCHANGES = { okx } satisfies Record<string, ExchangeBasics>;
export type ExchangeId = keyof typeof EXCHANGES;
export const isExchange = (id: string): id is ExchangeId => Object.hasOwn(EXCHANGES, id);
export const exchangeName = (id: string): string => (isExchange(id) ? EXCHANGES[id].name : id);

/** An order's request in words, or null when this program does not understand all of it. */
export const summaryOf = (shown: Pick<ShownOrder, "venue" | "request">): OrderSummary | null =>
  isExchange(shown.venue) ? EXCHANGES[shown.venue].summarizeOrder(shown.request) : null;
export function titleOfOrder(shown: Pick<ShownOrder, "venue" | "request">): string {
  const summary = summaryOf(shown);
  return summary === null ? "看不懂的订单" : titleOf(summary);
}
