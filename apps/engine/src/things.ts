// What the engine stores of each thing that has a state. The state itself is the machine's.
import type { Ended } from "@sunshine/capabilities/tools";
import type { MachineName } from "@sunshine/shared/machine";
import type { Manifest } from "@sunshine/shared/package";
import type { ShownOrder } from "@sunshine/shared/records";
import type { Assertion, Keys, Sealed } from "@sunshine/shared/requests";

/** An order as a strategy writes it: the exchange it is for says what is in it. */
export type Order = Record<string, unknown>;
/** How an order ended, as its strategy hears it. `void`: the owner rejected it, or it was never signed. */
export type EndedOrder = { id: string; kind: "open" | "close" } & (Ended | { result: "void" });

export interface OrderData {
  id: string;
  strategy: string;
  version: string;
  /** The keys the strategy had when it asked for it: the order is looked up with them. */
  keys: Keys;
  kind: "open" | "close";
  order: Order;
  why: string;
  shown: ShownOrder;
  title: string;
  lines: string[];
  signature_seconds: number;
  hash: string;
  created_at: string;
  /** What the owner reads of how it went. */
  note: string;
  fill: string;
  /** What its capability said of how it ended; null while it has not, and for one that never got there. */
  ended: Ended | null;
  window_ends: string | null;
  /** When it was signed last. */
  since: string | null;
  /** Whether the owner was told that it takes long. */
  reminded: boolean;
  signed_by?: string;
}

/** What the engine sends a strategy: what happened, by its name, and what belongs to it. */
export type Action = { type: string } & Record<string, unknown>;
/** What waits for a strategy: the action, how often it was tried and, for a button, the request that
 * asked for it; how an order ended also until when it rests after a try that failed. */
export type Todo = [action: Action, tries: number, request?: string | null, rests?: string];
export interface RunData {
  version: string;
  manifest: Manifest;
  params: Record<string, string | number>;
  keys: Keys;
  funds: { metric: string; coin: string } | null;
  /** Its state, less what only the owner changes, which is `params`. */
  memory: Record<string, unknown>;
  /** What it has now, and what it had when this version took over. */
  has: number | null;
  began: number | null;
  failures: number;
  todo: Todo[];
  came_of?: Record<string, [ok: boolean, text: string]>;
  worked_at?: string;
  told_faulty_at?: string;
  /** When each of its timed actions is due next; made when it starts. */
  timers?: Record<string, string>;
}

export interface VersionData {
  package: string;
  result: number | null;
  fault: string;
  /** Set when it became current: only its page differed, so nothing that ran had to stop. */
  page_only?: boolean;
}

export interface KeyData {
  name: string;
  capability: string;
  /** Which of the capability's keys it is. */
  secret: string;
  account: string;
  account_name: string;
  main: boolean;
  label: string;
  reason: string;
  sealed: Sealed | null;
  mark?: string;
  /** Days without use after which the exchange stops it; null when it does not. */
  idle_days?: number | null;
}
export interface KeyUse {
  used_at: string;
}

/** A request as the frontend hands it over; the engine believes none of it. */
export interface Asked {
  id: string;
  kind: string;
  target: string;
  expires_at: string;
  [field: string]: unknown;
}
export interface CommandData {
  request: Asked;
  assertion: Assertion | null;
  sealed: Sealed | null;
  answer: string;
}

export interface Kinds {
  order: OrderData;
  strategy_run: RunData;
  package_version: VersionData;
  exchange_key: KeyData;
  key_use: KeyUse;
  command: CommandData;
  emergency_stop: object;
  opens_switch: object;
  strategy_health: object;
}
export type Kind = keyof Kinds & MachineName;

export interface Thing<K extends Kind> {
  machine: K;
  id: string;
  state: string;
  data: Kinds[K];
}
