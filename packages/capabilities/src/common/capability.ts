// What a capability is, whichever it is, and how a tool of it is written: once, what it is beside how it
// is done. Nothing here is ever handed a secret; a tool asks for a signature.
import { z } from "zod";
import type { OrderRequest, Query, SecretSpec, SignedQuery, Signer } from "./signer.ts";

type Given<T> = T | Promise<T>;
export type Secrets = Record<string, SecretSpec>;
type By<S extends Secrets, Signing> = {
  [N in keyof S]: S[N]["signing"] extends Signing ? N : never;
}[keyof S];

/** The way out. A capability reaches its `origins` and nothing else, whatever it asks for. */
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
/** These origins and no others, or any public address. */
export type Origins = readonly string[] | "public";

/** What the engine lends a tool while it runs: signatures, never a secret. */
export interface Engine<S extends Secrets> extends Net {
  /** Signs with a secret the engine keeps, at once. */
  sign(secret: By<S, "auto">, query: Query): Promise<SignedQuery>;
  /** Asks for the owner's signature, which takes as long as it takes: an order waits for it. */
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
/** And while one of its orders goes on. */
export type EngineForOrder<S extends Secrets> = Omit<Engine<S>, "orders">;

/** What a capability says of an order it asks for. */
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
/** What a capability's `onOrder` hears on an order's way. */
export type Message =
  /** The owner signed: `signed` is what came from their phone, and nobody looked at it yet. */
  | { type: "signed"; signed: unknown }
  /** It was sent, or may have been: time to ask what became of it. */
  | { type: "look" };
/** How an order ends, as far as a capability can say. That the owner rejected it or let it expire, the
 * engine says. */
export type Ended =
  | { result: "filled"; size: string; price: string }
  | { result: "unfilled" }
  | { result: "rejected"; reason: string };
/** An order as `onOrder` has it while it takes in one message. */
export interface Order {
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
  end(ended: Ended): void;
}
/** Takes in one message. An order that was sent and of which it then says nothing was taken by the
 * exchange, and is looked up from there on. It raises when it cannot tell. */
export type OnOrder<S extends Secrets> = (
  message: Message,
  order: Order,
  on: EngineForOrder<S>,
) => Promise<void>;

/** As MCP names them. */
export interface Annotations {
  /** It changes nothing. */
  readOnlyHint: boolean;
  /** A stranger reads what it is called with. The manifest then says what that is. */
  openWorldHint?: boolean;
}
export interface Tool<
  S extends Secrets = Secrets,
  I extends z.ZodType = z.ZodType,
  O extends z.ZodType = z.ZodType,
> {
  /** What approving it lets the strategy do, in the owner's words. */
  title: string;
  /** What an agent is told of it. */
  description: string;
  inputSchema: I;
  outputSchema: O;
  annotations: Annotations;
  /** Which of the capability's secrets it takes, the platform's own use of them included. It is lent the
   * signatures of these and of no other. */
  secrets: readonly (keyof S & string)[];
  /** How it is done. The engine alone calls it. */
  call(input: z.output<I>, on: Engine<S>): Given<z.input<O>>;
}

/** What the place a key is for says of it. */
export interface KeyInfo {
  /** What it may do. Whether that is too much or too little the engine judges, the same for all.
   * `more` is whatever else there is beside reading, known or not. */
  can: { trade: boolean; withdraw: boolean; more: boolean };
  account: string;
  main: boolean;
  label: string;
  /** Days without use after which it is stopped there; null when it never is. */
  idleDays: number | null;
}
/** What a capability that takes secrets says of them. A key is checked, wherever it is kept, by one
 * question signed with it. */
export interface Signs {
  /** These compute and nothing more. */
  format: Pick<Signer, "buildKeyInfoQuery" | "signQuery" | "readSigner" | "summarizeOrder">;
  /** Asks that question. Raises KeyRefused when the key is not taken there, NoAnswer when nothing is
   * known of it. */
  readKeyInfo(proof: SignedQuery, on: Net): Promise<KeyInfo>;
}

/** A tool, whichever: what it takes and gives is held to its schemas, so `call` has no types here. */
export type AnyTool = Omit<Tool, "call"> & { call(input: never, on: never): unknown };
/** A capability, whichever: all the engine, the pages and the back end know of one. */
export interface AnyCapability {
  title: string;
  origins: Origins;
  secrets: Secrets;
  /** Null when it takes no secret. */
  signs: Signs | null;
  tools: Record<string, AnyTool>;
}
type Schemas = Record<string, z.ZodType>;
/** A capability as it is written: all of it in one place, and held together by the compiler. A tool takes
 * only a secret named above it, is called with what its own `inputSchema` reads and gives what its
 * `outputSchema` takes; one that takes secrets says how it signs, and one that takes none cannot. */
export function capability<
  const S extends Secrets,
  I extends Schemas,
  O extends Record<keyof I, z.ZodType>,
>(
  it: {
    title: string;
    origins: Origins;
    secrets: S;
    // The schemas are read first, each by itself, so that `call` below is checked against them.
    tools: { [K in keyof I]: { inputSchema: I[K] } } & {
      [K in keyof O]: { outputSchema: O[K] };
    } & {
      [K in keyof I]: Tool<S, I[K], O[K]>;
    };
  } & ([keyof S] extends [never] ? { signs?: never } : { signs: Signs }),
): Capability<S, { [K in keyof I]: Tool<S, I[K], O[K]> }> {
  const { title, origins, secrets, tools } = it;
  const signs = (it.signs ?? null) as Capability<S>["signs"];
  return { title, origins, secrets, signs, tools };
}
/** One as `capability` gives it. */
export interface Capability<
  S extends Secrets = Secrets,
  T extends Record<string, AnyTool> = Record<string, AnyTool>,
> extends AnyCapability {
  secrets: S;
  signs: [keyof S] extends [never] ? null : Signs;
  tools: T;
}

const Words = z
  .record(z.string(), z.unknown())
  .nullish()
  .transform((q) => Object.fromEntries(Object.entries(q ?? {}).map(([k, v]) => [k, String(v)])));
/** One question, by its path. */
export const Read = z.strictObject({ path: z.string(), query: Words });
/** Asking for an order and following it. What an order holds is for the exchange to say. */
export const Orders = {
  /** One that is read where it is written out, which says what is wrong with it. */
  any: z.record(z.string(), z.unknown(), "an order is an object"),
  propose: <T extends z.ZodType<Record<string, unknown>>>(order: T) => ({
    inputSchema: z.strictObject({
      kind: z.enum(["open", "close"], 'kind is "open" or "close"'),
      order,
      why: z.string("why is a text"),
      minutes: z.number("minutes is a number").default(30),
    }),
    outputSchema: z.object({ orderId: z.string() }),
  }),
  follow: {
    inputSchema: z.strictObject({ orderId: z.unknown().transform(String) }),
    outputSchema: z.void(),
  },
};
