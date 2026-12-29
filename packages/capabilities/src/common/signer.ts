import type { OrderRequest } from "@sunshine/shared/records";
import type { OrderSummary } from "./summary.ts";

export type { OrderRequest };

/** A key as it was typed: what its `fields` name. */
export type ExchangeKey = Record<string, string>;
/** Something to ask by GET. */
export interface Query {
  path: string;
  query: Record<string, unknown>;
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

/** An exchange as its sign.ts has it. */
export interface Signer {
  name: string;
  secrets: Record<string, SecretSpec>;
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
