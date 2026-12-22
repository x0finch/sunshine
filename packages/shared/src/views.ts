// What the frontend's endpoints answer.
import type { Manifest, PageSpec } from "./package.ts";
import type {
  EngineRecord,
  OrderRecord,
  StrategyRecord,
  Transition,
  VersionRecord,
} from "./records.ts";

export interface Board {
  link: { state: string; last_seen: string };
  engine: EngineRecord | null;
  strategies: StrategyRecord[];
  orders: OrderRecord[];
  versions: (VersionRecord & { type: string })[];
  sparks: Record<string, number[]>;
}

export interface Series {
  at: string[];
  value: number[];
}

export interface StrategyPage {
  strategy: StrategyRecord | null;
  manifest: Manifest | null;
  page: PageSpec | null;
  metrics: Record<string, Series>;
  versions: (VersionRecord & { type: string })[];
  steps: Transition[];
  switches: { at: string; version: string }[];
  params: { at: string; name: string; value: unknown }[];
}

export interface VersionPage {
  version: VersionRecord & { type: string };
  files: Record<string, string>;
  against: { id: string; files: Record<string, string> } | null;
  steps: Transition[];
}

export interface People {
  owner: { name: string; keys: { id: string; spki: string }[] };
  agents: { id: string; name: string; state: string; created_at: string; submitted: number }[];
  viewers: { id: string; name: string; state: string; created_at: string }[];
}

export interface RequestState {
  id: string;
  state: string;
  answer: string;
  /** A credential or link just made; given in this one answer and stored nowhere. */
  secret?: string;
}
