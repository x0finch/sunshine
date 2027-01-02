// What the engine reports and the frontend stores and shows as it came.
import type { Keys } from "./requests.ts";

/** What the engine asks the owner to sign; its hash is what the passkey signs. What the order is says
 * nothing here but the request: the phone reads it out of that itself (summaryOf). */
/** An order as the exchange is to get it, not signed yet: what the owner is shown and signs. */
export interface OrderRequest {
  method: "POST";
  url: string;
  body: string;
}

export interface ShownOrder {
  id: string;
  capability: string;
  /** The key it is to be signed with. */
  key: string;
  /** The account it trades on and the strategy that asks for it, by the names the owner knows. */
  account: string;
  strategy: string;
  /** What the engine worked out, for information: what becomes of the position, and what the order
   * comes to by the size of a contract, each a label and words. */
  position: string;
  estimate: [label: string, words: string][];
  expiresAt: string;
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
  createdAt: string;
  /** Why the engine did not take the last signature, or what the exchange said. */
  note: string;
  fill: string;
  /** When the last signed request stops being valid at the exchange. */
  windowEnds: string | null;
}
export interface StrategyRecord {
  id: string;
  name: string;
  kind: "code" | "agent" | "monitor";
  trades: boolean;
  state: string;
  opens: string;
  version: string;
  params: Record<string, string | number>;
  /** Its state, less what only the owner changes, which is `params`. */
  report: Record<string, unknown>;
  /** What it puts on the overview, in its own words. */
  overview: { label: string; value: string | number | boolean | null; unit: string }[];
  keys: Keys;
  /** What it says it has, under the metric and in the coin its manifest names; null when it names none. */
  funds: { metric: string; coin: string; now: number | null } | null;
  /** Why it cannot trade although it runs, such as a key that is dead; or empty. */
  trouble: string;
  health: string;
  /** When it last did its work. */
  updatedAt: string;
  /** When its timed actions come, as it stands now; missing in what an engine of before said. */
  timetable?: TimedEntry[];
}
/** One of a strategy's timed actions: by a cron in UTC, or once at a moment. `own`: the strategy set
 * it while it ran; its manifest did not. The next time is reckoned by who reads it. */
export interface TimedEntry {
  name: string;
  title: string;
  comes: { cron: string } | { at: string };
  own: boolean;
}

/** What the platform read for a strategy in one call: the tool, what it asked and what came back, as
 * JSON cut short. `cut`: characters of the answer left out. */
export interface RunRead {
  asked: string;
  answer: string;
  ms: number;
  ok: boolean;
  cut: number;
}
/** One step of a call, in the order it happened. Reads of the same tool one after another are one
 * step; `left`: reads of it not kept. */
export type RunStep =
  | { kind: "why"; text: string }
  | { kind: "read"; tool: string; reads: RunRead[]; left: number }
  | { kind: "log"; text: string }
  | { kind: "state"; label: string; from: string; to: string }
  | { kind: "order"; id: string }
  | { kind: "notice"; text: string }
  | { kind: "cron"; title: string; to: string }
  | { kind: "error"; text: string };
/** One call into a strategy: why, how long, how it ended, and what it did on the way. `cut`: the
 * engine stopped while it ran. `left`: steps not kept. */
export interface RunRecord {
  strategy: string;
  version: string;
  title: string;
  at: string;
  took: number;
  end: "done" | "failed" | "cut";
  /** What is said of it in a list: its last line of log, or why it failed. */
  last: string;
  steps: RunStep[];
  left: number;
}
/** A run as a list shows it: its steps are read when it is opened. `id` names it there. */
export type RunRow = Omit<RunRecord, "steps" | "left"> & { id: number };
/** A page of runs, the newest first; `next` is the `before` of the next page, null after the last. */
export interface RunsPage {
  runs: RunRow[];
  next: number | null;
}
export interface VersionRecord {
  id: string;
  package: string;
  /** What its manifest calls it. */
  name: string;
  /** Which draft of its package it is: the next number each time one is handed in. */
  n: number;
  /** Which version it is, counted among those the owner approved; null for a draft he has not. */
  release: number | null;
  /** For a draft: which version it would be, and which draft of that one it is, counted from 1 among
   * those handed in since the last approval. Null for a version, and until the engine said it. */
  draft: { of: number; nth: number } | null;
  state: string;
  hash: string;
  author: string;
  base: string;
  note: string;
  createdAt: string;
  /** Why the engine would refuse to switch to it now; empty when it would not. */
  blocked: string;
  /** Nothing but its page differs from the version that is current, byte by byte. */
  display: boolean;
  /** Parameters that fall back to the default because the present value is out of range. */
  dropped: string[];
  /** How much its funds changed while this version ran, in its coin; null before it said any. */
  result: number | null;
}
export interface KeyRecord {
  id: string;
  state: string;
  name: string;
  capability: string;
  /** Which of the capability's keys it is, and who signs with it: the engine by itself or the owner. */
  secret: string;
  signing: "auto" | "manual";
  /** The account's own number at the exchange, and what the administrator calls it. */
  account: string;
  accountName: string;
  /** The key's name at the exchange. */
  label: string;
  reason: string;
  /** The state of `keyUse`; null for a key the exchange does not stop for lying unused. */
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
  /** P-256 public key the phone seals to, base64url of the uncompressed point. */
  sealKey: string;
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
/** The points of a figure said in one minute. `minute`: the first sixteen characters of their `at`.
 * A value is whatever the strategy holds in the field, as JSON: a number, a text, a list. */
export interface PointMinute {
  strategy: string;
  name: string;
  minute: string;
  points: [at: string, value: unknown][];
}
/** A page of a figure's course, the newest first, and where the next starts: an opaque mark to give
 * back as `before`; null after the last. */
export interface CoursePage {
  points: [at: string, value: unknown][];
  next: string | null;
}
/** The most bytes of one value of a figure, as JSON: a minute of a figure said every second stays
 * well inside what one call carries. */
export const MOST_POINT_BYTES = 8192;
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
      data: Pick<
        VersionRecord,
        "id" | "state" | "release" | "draft" | "blocked" | "display" | "dropped" | "result"
      >;
    }
  | { rev: number; kind: "notice"; data: Notice }
  | { rev: number; kind: "key"; data: KeyRecord }
  | { rev: number; kind: "engine"; data: EngineRecord }
  | { rev: number; kind: "transition"; data: Transition }
  | { rev: number; kind: "log"; data: LogLine }
  | { rev: number; kind: "run"; data: RunRecord }
  | { rev: number; kind: "metric"; data: MetricPoint }
  /** Every point of a figure whose course a strategy keeps, of one minute, sent once it is over;
   * `metric` is what of it is said with the strategy, seldom. */
  | { rev: number; kind: "points"; data: PointMinute }
  | { rev: number; kind: "answer"; data: { id: string; ok: boolean; text: string } }
  | { rev: number; kind: "thing"; data: KeptThing }
  | { rev: number; kind: "dropPoints"; data: { strategy: string } };

/** What the engine keeps of a thing that has a state, as it stands now. `id` is the machine's name
 * and the thing's, as `machine/id`; `gone`: nothing of it is kept any more. */
export interface KeptThing {
  id: string;
  state: string;
  /** How many lines of its history there are: the next goes on from there. */
  steps?: number;
  data: unknown;
  gone?: boolean;
}
/** A thing the engine kept, as it is read back. */
export interface StoredThing {
  machine: string;
  id: string;
  state: string;
  /** How many lines of its history there are. */
  steps?: number;
  data: unknown;
}
/** What an engine is told when it starts: its number, which no other engine's calls are taken
 * under from then on, and what it needs before it reads back what it kept. */
export interface BeginAnswer {
  generation: number;
  /** The highest number of each that was given out. */
  /** The highest number of each that was given out, and the last package version the engine took
   * in. */
  counters: { order: number; notice: number; package: number };
  /** How each package version went, for whether one of them was ever the one that ran. */
  history: { id: string; event: string; to: string }[];
  /** Signatures an engine before was handed and did not answer, their deadline passed or not: they
   * may have been sent, and are looked up before anything else. What was sealed is not among them. */
  handed: { request: unknown; assertion: unknown; sealed: null }[];
}
/** A page of what the engine kept, from the thing after `after` on; `next` is empty after the last. */
export interface ThingsPage {
  things: StoredThing[];
  next: string;
}

export interface SyncBody {
  /** The last package version the engine has. */
  after: number;
  uploads: Upload[];
  /** The number the engine was given when it started; an engine of before numbers says none. */
  generation?: number;
}
export interface SyncAnswer {
  now: string;
  /** `before`: it was handed to an engine before this one, which may have acted on it. */
  requests: { request: unknown; assertion: unknown; sealed: unknown; before?: boolean }[];
  packages: (Omit<
    VersionRecord,
    "name" | "state" | "release" | "draft" | "blocked" | "display" | "dropped" | "result"
  > & {
    seq: number;
    files: Record<string, string>;
  })[];
}
