// What a service is to the engine: the owner's secrets it takes, how it signs, and the tools a strategy
// calls. Its types come from packages/shared/src/services.ts: one that leaves a tool out, or gives it
// other types, does not compile. No service is ever handed a secret; it asks for a signature.
import type { Query, SignedQuery } from "@sunshine/exchanges/request";
import type { InputOf, OutputOf, ServiceSpec, ToolSpec } from "@sunshine/shared/services";
import type { OrderHandle, OrderMessage, Wanted } from "../orders.ts";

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
type KeptOn<S extends Secrets, Where> = {
  [N in keyof S]: S[N]["keptOn"] extends Where ? N : never;
}[keyof S];

/** Signs with a secret the engine keeps, at once. */
interface Signing<Name> {
  sign(name: Name, query: Query): Promise<SignedQuery>;
}
/** Asks for the owner's signature, which takes as long as it takes: an order waits for it. */
interface Ordering<S extends Secrets> {
  orders: {
    create(
      wanted: Omit<Wanted, "content"> & { content: Omit<Wanted["content"], "service"> },
    ): Promise<string>;
    /** Says what becomes of the order. In memory alone: after a restart it is said again. */
    on(id: string, onOrder: OnOrder<S>): void;
  };
}
/** What the engine lends a service while a tool of it runs. */
export type Lent<S extends Secrets> = Net &
  ([KeptOn<S, "engine">] extends [never] ? unknown : Signing<KeptOn<S, "engine">>) &
  ([KeptOn<S, "signer">] extends [never] ? unknown : Ordering<S>);
/** And while one of its orders goes on. */
export type LentToOrder<S extends Secrets> = Net & Signing<KeptOn<S, "engine">>;
export type OnOrder<S extends Secrets> = (
  message: OrderMessage,
  order: OrderHandle,
  on: LentToOrder<S>,
) => Promise<void>;

/** What the place a key is for says of it. */
export interface Owned {
  account: string;
  main: boolean;
  label: string;
  /** Days without use after which it is stopped there; null when it never is. */
  idleDays: number | null;
}
/** How a secret is checked, wherever it is kept: by one question signed with it. */
export interface Checks {
  /** The id of the key that signed that question; null unless it is exactly that one. */
  signedBy(proof: unknown, at: string): string | null;
  /** Asks it. Raises KeyRefused when the key is not taken there, Refused when it may do too much or
   * too little, NoAnswer when nothing is known of it. */
  check(proof: SignedQuery, on: Net): Promise<Owned>;
}
/** How it signs: it computes and nothing more, wherever the secret is. */
export interface Signs {
  buildKeyInfoQuery(): Query;
  signQuery(query: Query, key: Record<string, string>, at: string): Promise<SignedQuery>;
}

type Tool<T extends ToolSpec, S extends Secrets> = (
  input: InputOf<T>,
  on: Lent<S>,
) => Given<OutputOf<T>>;

export interface Service<S extends ServiceSpec> {
  title: string;
  reach: Reach;
  secrets: { [N in keyof S["secrets"]]: Checks };
  /** Null when it takes no secret. */
  signs: [keyof S["secrets"]] extends [never] ? null : Signs;
  tools: { [N in keyof S["tools"]]: Tool<S["tools"][N], S["secrets"]> };
}
