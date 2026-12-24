// What the engine asks of an exchange: to turn a strategy's intent into a request, and to say what
// the exchange answered. Nothing here sends anything, remembers anything or decides what happens
// next: venue.ts sends and orders.ts decides, the same for every exchange.
//
// build… writes what is to be sent, parse… reads what came back.
import {
  EXCHANGES,
  type ExchangeBasics,
  type ExchangeId,
  type OrderRequest,
  type Query,
} from "@sunshine/shared/exchange";
import type { Decimal } from "./number.ts";
import { okx } from "./okx.ts";
import type { Order } from "./things.ts";

/** What a strategy wants. What an order holds is the exchange's own to say. */
export interface Intent {
  kind: "open" | "close";
  order: Order;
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

export interface Exchange extends ExchangeBasics {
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
}

export const exchanges: Record<ExchangeId, Exchange> = { okx: { ...EXCHANGES.okx, ...okx } };
