// What a service is to the engine: how it signs, what a key of it may do, and the tools a strategy calls.
// Its types come from its declaration, its tools.ts: one that leaves a tool out, or gives it other types,
// does not compile. No service is ever handed a secret; it asks for a signature.
import type { OrderRequest, Query, SignedQuery, Signer } from "./signer.ts";
import type { InputOf, OutputOf, ServiceSpec, ToolSpec } from "./spec.ts";

type Given<T> = T | Promise<T>;

/** The way out. What a service may reach is its `reach`, whatever it asks for. */
export interface Net {
  now(): Date;
  /** The answer, parsed. Raises NoAnswer when nothing readable came back. */
  fetch(url: string, how?: Partial<Asking>): Promise<unknown>;
}
export interface Asking {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body: string;
}
export type Reach =
  | "public"
  /** These origins and no others; what marks a request as one of demo trading. */
  | { origins: readonly string[]; demoHeaders: Record<string, string> };

type Secrets = ServiceSpec["secrets"];
type By<S extends Secrets, Signing> = {
  [N in keyof S]: S[N]["signing"] extends Signing ? N : never;
}[keyof S];

/** Signs with a secret the engine keeps, at once. */
interface Signing<Name> {
  sign(secret: Name, query: Query): Promise<SignedQuery>;
}
/** What a service says of an order it asks for. */
export interface OrderWanted {
  kind: "open" | "close";
  /** As the strategy wrote it. */
  order: Record<string, unknown>;
  why: string;
  minutes: number;
  /** What the owner signs, less what the engine adds to it: what becomes of the position, and what the
   * order comes to, are for information. */
  content: { request: OrderRequest; position: string; estimate: [label: string, words: string][] };
  /** What it is, in one line, and in full. */
  title: string;
  lines: string[];
  /** How long a signature on it is valid. */
  signatureSeconds: number;
}
export type Outcome = { result: "filled"; fill: string } | { result: "unfilled"; note: string };
/** Asks for the owner's signature, which takes as long as it takes: an order waits for it. */
interface Ordering<S extends Secrets> {
  orders: {
    create(
      wanted: OrderWanted & {
        /** Which one the owner is to sign it with. */
        secret: By<S, "manual">;
      },
    ): Promise<string>;
    /** Says what becomes of the order. In memory alone: after a restart it is said again. */
    on(id: string, onOrder: OnOrder<S>): void;
  };
}
/** What the engine lends a service while a tool of it runs. */
export type Lent<S extends Secrets> = Net &
  ([By<S, "auto">] extends [never] ? unknown : Signing<By<S, "auto">>) &
  ([By<S, "manual">] extends [never] ? unknown : Ordering<S>);
/** And while one of its orders goes on. */
export type LentToOrder<S extends Secrets> = Net & Signing<By<S, "auto">>;

/** What a service's `onOrder` hears on an order's way. */
export type OrderMessage =
  /** The owner signed: `signed` is what came from their phone, and nobody looked at it yet. */
  | { type: "signed"; signed: unknown }
  /** It was sent, or may have been: time to ask what became of it. */
  | { type: "look" };
/** An order as `onOrder` has it while it takes in one message. */
export interface OrderHandle {
  readonly id: string;
  readonly kind: "open" | "close";
  readonly request: OrderRequest;
  /** Sends what the owner signed, once for each signature, and gives the exchange's answer. Before that
   * the engine holds it to being exactly this order, signed with its key, and stores it. Raises Refused,
   * and sends nothing, when it is not or may not go now; NoAnswer when nothing readable came back. */
  send(signed: unknown): Promise<unknown>;
  /** It is not there. The owner is asked to sign again as soon as the last signature can no longer be
   * accepted, and not before. */
  again(note?: string): void;
  end(outcome: Outcome): void;
}
/** Takes in one message. An order that was sent and of which it then says nothing was taken by the
 * exchange, and is looked up from there on. It raises when it cannot tell. */
export type OnOrder<S extends Secrets> = (
  message: OrderMessage,
  order: OrderHandle,
  on: LentToOrder<S>,
) => Promise<void>;

/** What the place a key is for says of it. */
export interface Owned {
  /** What it may do. Whether that is too much or too little the engine judges, the same for all.
   * `more` is whatever else there is beside reading, known or not. */
  can: { trade: boolean; withdraw: boolean; more: boolean };
  account: string;
  main: boolean;
  label: string;
  /** Days without use after which it is stopped there; null when it never is. */
  idleDays: number | null;
}
/** What a service that takes secrets says of them. A key is checked, wherever it is kept, by one
 * question signed with it. */
export interface Signs {
  /** These compute and nothing more. */
  format: Pick<Signer, "buildKeyInfoQuery" | "signQuery" | "readSigner">;
  /** Asks that question. Raises KeyRefused when the key is not taken there, NoAnswer when nothing is
   * known of it. */
  whatItMay(proof: SignedQuery, on: Net): Promise<Owned>;
}

type Tool<T extends ToolSpec, S extends Secrets> = (
  input: InputOf<T>,
  on: Lent<S>,
) => Given<OutputOf<T>>;

export interface Service<S extends ServiceSpec> {
  title: string;
  reach: Reach;
  /** Null when it takes no secret. */
  signs: [keyof S["secrets"]] extends [never] ? null : Signs;
  tools: { [N in keyof S["tools"]]: Tool<S["tools"][N], S["secrets"]> };
}
