// A strategy's state, defined once in contracts/strategy_states.json and derived here from
// facts already in the databases; the supervisor derives the same states in Python, and both
// reproduce contracts/vectors/strategy_state.json. Nothing stores it.
import definition from "../../../../contracts/strategy_states.json";

export type StateId =
  | "draft"
  | "enable_requested"
  | "held"
  | "waiting_for_keys"
  | "running"
  | "new_version"
  | "taken_off"
  | "refused";

export interface StrategyState {
  state: StateId;
  /** The read slots it waits for; empty in any other state. */
  slots: string[];
}

export interface StateFacts {
  now: Date;
  holdSeconds: number;
  enabled: boolean;
  approved: string | null;
  /** Enable requests, each with the `previous` of the manifest it names. */
  requests: { manifest: string; previous: string | null; requestedAt: string }[];
  /** The latest registration; `manifest` is the hash it enables or takes off. */
  registration: {
    action: "enable" | "disable";
    manifest: string;
    submittedAt: string;
    expiresAt: string;
  } | null;
  readSlots: string[];
  readKeys: string[];
}

const at = (iso: string) => Date.parse(iso);

export function deriveState(f: StateFacts): StrategyState {
  const open = f.requests.filter((r) => r.manifest !== f.approved && r.previous === f.approved);
  const reg = f.registration;
  const now = f.now.getTime();
  if (f.enabled && f.approved !== null) {
    if (
      reg !== null &&
      reg.action === "enable" &&
      reg.manifest === f.approved &&
      now < at(reg.submittedAt) + f.holdSeconds * 1000
    ) {
      return { state: "held", slots: [] };
    }
    const missing = f.readSlots.filter((s) => !f.readKeys.includes(s));
    if (missing.length > 0) return { state: "waiting_for_keys", slots: missing };
    return { state: open.length > 0 ? "new_version" : "running", slots: [] };
  }
  if (
    reg !== null &&
    reg.action === "enable" &&
    at(reg.expiresAt) <= now &&
    !open.some((r) => at(r.requestedAt) > at(reg.submittedAt))
  ) {
    return { state: "refused", slots: [] };
  }
  if (open.length > 0) return { state: "enable_requested", slots: [] };
  return { state: f.approved !== null ? "taken_off" : "draft", slots: [] };
}

/** The states in which the strategy is enabled with an approved manifest: its process runs. */
export const RUNS: ReadonlySet<StateId> = new Set(definition.runs as StateId[]);

/** Each state's one Chinese label, from the contract. */
export const LABEL = Object.fromEntries(definition.states.map((s) => [s.id, s.label])) as Record<
  StateId,
  string
>;

/** What the console shows for a state: its label, and the slots it waits for. */
export const stateText = (s: StrategyState): string =>
  s.slots.length > 0 ? `${LABEL[s.state]}：${s.slots.join(", ")}` : LABEL[s.state];
