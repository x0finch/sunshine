// What the frontend's endpoints answer.
import type {
  EngineRecord,
  KeyRecord,
  OrderRecord,
  StrategyRecord,
  Transition,
  VersionRecord,
} from "./records.ts";

export interface Board {
  link: { state: string; lastSeen: string };
  engine: EngineRecord | null;
  /** The engine has the public key of the owner's passkey, so it does what he signs. */
  knowsOwner: boolean;
  strategies: StrategyRecord[];
  orders: OrderRecord[];
  /** Orders signed and handed over that the engine has not answered for. */
  signed: string[];
  /** The emergency stop was pressed and the engine has not had it yet. */
  stopping: boolean;
  versions: (VersionRecord & { type: string })[];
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
  /** As its file has it: read with `manifestIn`. */
  manifest: unknown;
  versions: (VersionRecord & { type: string })[];
  steps: Transition[];
  params: { at: string; name: string; value: unknown }[];
}

export interface VersionPage {
  version: VersionRecord & { type: string };
  files: Record<string, string>;
  against: { id: string; files: Record<string, string> } | null;
  steps: Transition[];
  /** Why the engine did not take the last approval of it; empty when there was none or it took it. */
  failed: string;
  /** What the owner said when rejecting it. */
  reason: string;
  /** The drafts of its package that wait or were rejected, itself among them; the oldest first. */
  drafts: (VersionRecord & { type: string })[];
}

export interface People {
  owner: { name: string; keys: { id: string; spki: string }[] };
  agents: { id: string; name: string; state: string; createdAt: string; submitted: number }[];
  viewers: { id: string; name: string; state: string; createdAt: string }[];
}

/** The owner's phones that take a push, each by the hash of its address. */
export type Phones = string[];

export interface OrderPage {
  order: OrderRecord;
  /** Which draft, and which version, of its strategy asked for it; null when that one is not kept. */
  version: Pick<VersionRecord, "release" | "draft"> | null;
  steps: Transition[];
  sealKey: string;
  /** Whether the engine is there to take a signature, and what it says of itself. */
  link: string;
  engine: EngineRecord | null;
  /** It was signed and handed over, and the engine has not answered for it. */
  signed: boolean;
  now: string;
}

export interface KeysPage {
  keys: KeyRecord[];
  /** P-256 public key keys are sealed to; empty before the engine first called. */
  sealKey: string;
}

export interface RequestState {
  id: string;
  state: string;
  answer: string;
  /** A credential or link just made; given in this one answer and stored nowhere. */
  secret?: string;
}
