// What the engine reports and the frontend stores and shows as it came.
import type { OrderRequest } from "@sunshine/venues/request";
import type { AnyManifest } from "./package.ts";
import type { Keys } from "./requests.ts";

/** What the engine asks the owner to sign; its hash is what the passkey signs. What the order is says
 * nothing here but the request: the phone reads it out of that itself (summaryOf). */
export interface ShownOrder {
  id: string;
  venue: string;
  /** The trade key it is to be signed with. */
  key: string;
  /** The account it trades on and the strategy that asks for it, by the names the owner knows. */
  account: string;
  strategy: string;
  demo: boolean;
  /** What the engine worked out, for information: what becomes of the position, and what the order
   * comes to by the size of a contract, each a label and words. */
  position: string;
  estimate: [label: string, words: string][];
  expires_at: string;
  request: OrderRequest;
}
export interface OrderRecord {
  id: string;
  strategy: string;
  version: string;
  kind: "open" | "close";
  state: string;
  why: string;
  shown: ShownOrder;
  hash: string;
  created_at: string;
  /** Why the engine did not take the last signature, or what the venue said. */
  note: string;
  fill: string;
  /** When the last signed request stops being valid at the venue. */
  window_ends: string | null;
}
export interface StrategyRecord {
  id: string;
  name: string;
  kind: "code" | "agent" | "monitor";
  trades: boolean;
  state: string;
  opens: string;
  /** What it calls the state it is in, by its name and as the owner reads it; only the older form says. */
  own: string;
  own_label: string;
  version: string;
  params: Record<string, string | number>;
  /** What it shows: the state of a reducer, or what one of the older form reported. */
  report: Record<string, unknown>;
  /** What it puts on the overview, in its own words. */
  overview: { label: string; value: string | number | boolean | null; unit: string }[];
  keys: Keys;
  /** What it says it has, under the metric and in the coin its page names; null when it names none. */
  funds: { metric: string; coin: string; now: number | null } | null;
  /** Why it cannot trade although it runs, such as a key that is dead; or empty. */
  trouble: string;
  health: string;
  /** When it last did its work. */
  updated_at: string;
}
export interface VersionRecord {
  id: string;
  package: string;
  /** What its manifest calls it. */
  name: string;
  n: number;
  state: string;
  hash: string;
  author: string;
  base: string;
  note: string;
  created_at: string;
  /** Why the engine would refuse to switch to it now; empty when it would not. */
  blocked: string;
  /** Nothing but its page differs from the version that is current, byte by byte. */
  display: boolean;
  /** Parameters that fall back to the default because the present value is out of range. */
  dropped: string[];
  /** How much its funds changed while this version ran, in its coin; null before it said any. */
  result: number | null;
}
export interface VersionFiles {
  files: Record<string, string>;
  manifest: AnyManifest;
}
export interface KeyRecord {
  id: string;
  state: string;
  name: string;
  role: "trade" | "read";
  venue: string;
  /** The account's own number at the venue, and what the administrator calls it. */
  account: string;
  account_name: string;
  main: boolean;
  /** The key's name at the venue. */
  label: string;
  reason: string;
  /** The state of `key_use`; null for a key the venue does not stop for lying unused. */
  use: string | null;
}
/** What a message says, in its parts; how they look is up to who shows them. */
export interface Message {
  /** To sign, to review, went well, went wrong, a strategy's own words, or only to know. */
  tone: "sign" | "review" | "good" | "bad" | "says" | "note";
  /** The strategy or key it is about, by name, and what became of it: read as one line. The name
   * may be empty. */
  of: string;
  what: string;
  lines: string[];
  /** Words of a strategy or an agent, which the platform does not check. */
  quote: { from: string; text: string } | null;
  /** The page of the console that shows more. */
  open: { label: string; path: string } | null;
}
/** A message to the owner, as the engine hands it over. */
export interface Notice {
  id: string;
  topic: "order" | "code" | "strategy" | "alert" | "key";
  /** It asks for a decision, so it waits among the approvals and is no news. */
  asks: boolean;
  message: Message;
  /** Two that wait and are about the same thing become one. */
  about: string | null;
  at: string;
}
/** The same, as the console shows it. */
export interface NoticeRecord extends Pick<Notice, "id" | "topic" | "message" | "at"> {
  state: string;
  count: number;
}
export interface EngineRecord {
  stop: string;
  demo: boolean;
  /** P-256 public key the phone seals to, base64url of the uncompressed point. */
  seal_key: string;
  version: string;
  /** Whose passkeys it takes orders from, by credential id; an older engine does not say. */
  owner?: string[];
}
export interface Transition {
  machine: string;
  id: string;
  seq: number;
  event: string;
  from: string;
  to: string;
  at: string;
}
export interface LogLine {
  strategy: string;
  version: string;
  at: string;
  level: "info" | "warning" | "error";
  text: string;
}
export interface MetricPoint {
  strategy: string;
  name: string;
  at: string;
  value: number;
}

export type Upload =
  | { rev: number; kind: "order"; data: OrderRecord }
  | { rev: number; kind: "strategy"; data: StrategyRecord }
  | {
      rev: number;
      kind: "version";
      data: Pick<VersionRecord, "id" | "state" | "blocked" | "display" | "dropped" | "result">;
    }
  | { rev: number; kind: "notice"; data: Notice }
  | { rev: number; kind: "key"; data: KeyRecord }
  | { rev: number; kind: "engine"; data: EngineRecord }
  | { rev: number; kind: "transition"; data: Transition }
  | { rev: number; kind: "log"; data: LogLine }
  | { rev: number; kind: "metric"; data: MetricPoint }
  | { rev: number; kind: "answer"; data: { id: string; ok: boolean; text: string } };

export interface SyncBody {
  /** The last package version the engine has. */
  after: number;
  uploads: Upload[];
}
export interface SyncAnswer {
  now: string;
  requests: { request: unknown; assertion: unknown; sealed: unknown }[];
  packages: (Omit<
    VersionRecord,
    "name" | "state" | "blocked" | "display" | "dropped" | "result"
  > & {
    seq: number;
    files: Record<string, string>;
  })[];
}
