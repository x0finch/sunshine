// What the engine stores of each thing that has a state. The state itself is the machine's.
import type { Ended } from "@sunshine/capabilities/tools";
import type { MachineName } from "@sunshine/shared/machine";
import type { Manifest } from "@sunshine/strategy/package";
import type { ShownOrder } from "@sunshine/shared/records";
import type { Assertion, Keys, Sealed } from "@sunshine/shared/requests";

/** An order as a strategy writes it: the exchange it is for says what is in it. */
export type Order = Record<string, unknown>;
/** Why an order never got to the exchange: the owner rejected it, it was not signed in time, or the
 * platform took it back. */
export type Voided = "rejected" | "expired" | "withdrawn";
/** How an order ended, as its strategy hears it. */
export type EndedOrder = { id: string; kind: "open" | "close" } & (
  | Ended
  | { result: "void"; why: Voided }
);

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
  signatureSeconds: number;
  hash: string;
  createdAt: string;
  /** What the owner reads of how it went. */
  note: string;
  fill: string;
  /** What its capability said of how it ended; null while it has not, and for one that never got there. */
  ended: Ended | null;
  /** Its time to be signed ran out. */
  expired: boolean;
  windowEnds: string | null;
  /** When it was signed last. */
  since: string | null;
  /** Whether the owner was told that it takes long. */
  signedBy?: string;
}

/** How an entry comes again: by a cron in UTC, or once. */
export type Comes = { cron: string } | { once: true };
export interface Entry {
  comes: Comes;
  /** When it is due. */
  next: string;
  /** The strategy set it while it ran; its manifest did not. */
  own: boolean;
  /** Calls begun for the time that is due, none of which ended: it is given up at the third. */
  tries: number;
}
/** When each of a strategy's timed actions comes next (runs/timetable.ts). */
export type Timetable = Record<string, Entry>;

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
  cameOf?: Record<string, [ok: boolean, text: string]>;
  workedAt?: string;
  /** When each of its timed actions comes next; made when it starts. */
  timetable?: Timetable;
  /** What an engine of before kept instead: when each was due. Made into the timetable and gone. */
  timers?: Record<string, string>;
  /** The call begun and not ended yet: stored with the try that counts it, gone with what the call
   * did. An engine that starts and finds it knows the one before stopped in it. */
  calling?: { title: string; why: string; at: string };
}

export interface VersionData {
  package: string;
  result: number | null;
  fault: string;
}

export interface KeyData {
  name: string;
  capability: string;
  /** Which of the capability's keys it is. */
  secret: string;
  account: string;
  accountName: string;
  label: string;
  reason: string;
  sealed: Sealed | null;
  mark?: string;
  /** Days without use after which the exchange stops it; null when it does not. */
  idleDays?: number | null;
}
export interface KeyUse {
  usedAt: string;
}

/** A request as the frontend hands it over; the engine believes none of it. */
export interface Asked {
  id: string;
  kind: string;
  target: string;
  expiresAt: string;
  [field: string]: unknown;
}
export interface CommandData {
  request: Asked;
  assertion: Assertion | null;
  sealed: Sealed | null;
  answer: string;
  /** It was handed to an engine before this one, which may have acted on it. */
  before?: boolean;
}

export interface Kinds {
  order: OrderData;
  strategyRun: RunData;
  packageVersion: VersionData;
  exchangeKey: KeyData;
  keyUse: KeyUse;
  command: CommandData;
  emergencyStop: object;
  opensSwitch: object;
  strategyHealth: object;
  strategyFalls: object;
  /** `toldAt`: when the owner was last told, from which the hour is counted. */
  faultNotice: { toldAt?: string };
  orderReminder: object;
}
export type Kind = keyof Kinds & MachineName;

export interface Thing<K extends Kind> {
  machine: K;
  id: string;
  state: string;
  data: Kinds[K];
}
