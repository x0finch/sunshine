// What the frontend's endpoints answer.
import type { Manifest, PageSpec } from "./package.ts";
import type {
  EngineRecord,
  KeyRecord,
  OrderRecord,
  StrategyRecord,
  Transition,
  VersionRecord,
} from "./records.ts";

export interface Board {
  link: { state: string; last_seen: string };
  engine: EngineRecord | null;
  /** The engine has the public key of the owner's passkey, so it does what he signs. */
  knows_owner: boolean;
  strategies: StrategyRecord[];
  orders: OrderRecord[];
  /** Orders signed and handed over that the engine has not answered for. */
  signed: string[];
  /** The emergency stop was pressed and the engine has not had it yet. */
  stopping: boolean;
  versions: (VersionRecord & { type: string })[];
  /** The version in use of each venue. */
  venues: VersionRecord[];
}

/** By strategy, the last figure of each day it said one, in its own coin; the oldest first. */
export type Funds = Record<string, { day: string; value: number }[]>;

export interface Series {
  at: string[];
  value: number[];
}

/** By name, what a strategy's charts draw. */
export type Metrics = Record<string, Series>;

export interface StrategyPage {
  strategy: StrategyRecord | null;
  manifest: Manifest | null;
  page: PageSpec | null;
  versions: (VersionRecord & { type: string })[];
  steps: Transition[];
  switches: { at: string; version: string }[];
  params: { at: string; name: string; value: unknown }[];
}

export interface VersionPage {
  version: VersionRecord & { type: string };
  files: Record<string, string>;
  against: { id: string; files: Record<string, string> } | null;
  /** The other versions of the same package, the newest first. */
  others: VersionRecord[];
  steps: Transition[];
}

export interface People {
  owner: { name: string; keys: { id: string; spki: string }[] };
  agents: { id: string; name: string; state: string; created_at: string; submitted: number }[];
  viewers: { id: string; name: string; state: string; created_at: string }[];
}

export interface OrderPage {
  order: OrderRecord;
  steps: Transition[];
  seal_key: string;
  /** Whether the engine is there to take a signature, and what it says of itself. */
  link: string;
  engine: EngineRecord | null;
  /** It was signed and handed over, and the engine has not answered for it. */
  signed: boolean;
  now: string;
}

export interface KeysPage {
  keys: KeyRecord[];
  venues: { id: string; name: string; algorithm: string; identity: string }[];
  /** P-256 public key keys are sealed to; empty before the engine first called. */
  seal_key: string;
}

export interface RequestState {
  id: string;
  state: string;
  answer: string;
  /** A credential or link just made; given in this one answer and stored nowhere. */
  secret?: string;
}
