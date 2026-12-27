// What the engine stores of each thing that has a state. The state itself is the machine's.
import type { MachineName } from "@sunshine/shared/machine";
import type { AnyManifest } from "@sunshine/shared/package";
import type { ShownOrder } from "@sunshine/shared/records";
import type { Assertion, Keys, Sealed } from "@sunshine/shared/requests";

export type Role = "trade" | "read";
/** An order as a strategy writes it: the venue it is for says what is in it. */
export type Order = Record<string, unknown>;
export interface EndedOrder {
  id: string;
  state: string;
  kind: "open" | "close";
  order: Order;
  fill: string;
}

export interface OrderData {
  id: string;
  strategy: string;
  version: string;
  reader: string | null;
  kind: "open" | "close";
  order: Order;
  why: string;
  shown: ShownOrder;
  hash: string;
  created_at: string;
  note: string;
  fill: string;
  window_ends: string | null;
  /** Its id at the venue. */
  at_venue: string;
  signed_by?: string;
}

/** What waits for a strategy: the method, its arguments, how often it was tried and, for a
 * command, the request that asked for it; how an order ended also until when it rests after a try
 * that failed. */
export type Todo = [
  method: string,
  args: unknown[],
  tries: number,
  request?: string | null,
  rests?: string,
];
export interface RunData {
  version: string;
  manifest: AnyManifest;
  own: string;
  own_label: string;
  params: Record<string, string | number>;
  keys: Keys;
  metrics: string[];
  funds: { metric: string; coin: string } | null;
  /** Of a reducer: its state, less what only the owner changes, which is `params`. */
  memory: Record<string, unknown>;
  report: Record<string, unknown>;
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
  /** Where it stood when a reducer took over from the older form, for going back. */
  older?: Pick<RunData, "own" | "memory" | "report">;
}

export interface VersionData {
  /** Its manifest is none this engine can read. */
  unread?: boolean;
  package: string;
  result: number | null;
  fault: string;
}

export interface KeyData {
  name: string;
  role: Role;
  venue: string;
  account: string;
  account_name: string;
  main: boolean;
  label: string;
  reason: string;
  sealed: Sealed | null;
  mark?: string;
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
