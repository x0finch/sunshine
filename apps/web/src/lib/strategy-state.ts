// A strategy's state, defined once in contracts/strategy_states.json and derived here from
// facts already in the databases, the signer's receipts among them; the supervisor derives
// the same states in Python, and both reproduce contracts/vectors/strategy_state.json.
// Nothing stores it.
import definition from "../../../../contracts/strategy_states.json";

export type StateId =
  | "draft"
  | "enable_requested"
  | "held"
  | "running"
  | "new_version"
  | "taken_off"
  | "refused";

export interface StrategyState {
  state: StateId;
  /** When the signer's hold ends, as its `held` receipt says; only in `held`. */
  hold_ends?: string;
  /** The signer's reason; only in `refused`. */
  reason?: string;
}

/** The latest receipt the signer wrote about a registration. */
export interface Decision {
  status: "held" | "applied" | "undone" | "refused";
  detail?: string;
  hold_ends?: string;
}

export interface StateFacts {
  enabled: boolean;
  approved: string | null;
  /** Enable requests, each with the hash of the manifest it names. */
  requests: { manifest: string; requestedAt: string }[];
  /** The latest registration; `manifest` is the hash it enables or takes off. */
  registration: {
    action: "enable" | "disable";
    manifest: string;
    submittedAt: string;
    decision: Decision | null;
  } | null;
  /** The signer's word on the registration the supervisor applied for the approved manifest. */
  approval: Decision | null;
}

const at = (iso: string) => Date.parse(iso);

/** The latest request, when its manifest is not the approved one. */
export function openRequest(f: Pick<StateFacts, "approved" | "requests">) {
  let latest: StateFacts["requests"][number] | null = null;
  for (const r of f.requests)
    if (latest === null || at(r.requestedAt) > at(latest.requestedAt)) latest = r;
  return latest !== null && latest.manifest !== f.approved ? latest : null;
}

export function deriveState(f: StateFacts): StrategyState {
  const open = openRequest(f);
  // Only an enable's decision changes what the strategy is: a disable is off at once.
  const enable = f.registration?.action === "enable" ? f.registration : null;
  const decided = enable?.decision ?? null;
  const refused = (d: Decision): StrategyState =>
    d.detail === undefined ? { state: "refused" } : { state: "refused", reason: d.detail };
  if (decided?.status === "held") {
    return decided.hold_ends === undefined
      ? { state: "held" }
      : { state: "held", hold_ends: decided.hold_ends };
  }
  if (f.enabled && f.approved !== null) {
    if (f.approval?.status === "undone") return { state: "taken_off" };
    if (f.approval?.status === "refused") return refused(f.approval);
    return { state: open !== null ? "new_version" : "running" };
  }
  if (
    enable !== null &&
    decided?.status === "refused" &&
    !(open !== null && at(open.requestedAt) > at(enable.submittedAt))
  ) {
    return refused(decided);
  }
  if (open !== null) return { state: "enable_requested" };
  return { state: f.approved !== null ? "taken_off" : "draft" };
}

/** Each state's one Chinese label, from the contract. */
export const LABEL = Object.fromEntries(definition.states.map((s) => [s.id, s.label])) as Record<
  StateId,
  string
>;

const clock = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;

/** What the console shows for a state: its label, then the hold's end or the reason. */
export function stateText(s: StrategyState): string {
  if (s.hold_ends !== undefined) return `${LABEL[s.state]}：至 ${clock(s.hold_ends)}`;
  if (s.reason !== undefined) return `${LABEL[s.state]}：${s.reason}`;
  return LABEL[s.state];
}

/**
 * Whether the supervisor runs the strategy's processes (contracts/strategy_states.json `runs`):
 * only while the signer holds or applied the registration the supervisor applied for the
 * approved manifest. Rows after it change nothing until the supervisor applies one.
 */
export function runs(f: StateFacts): boolean {
  if (!f.enabled || f.approved === null || f.approval === null) return false;
  return f.approval.status === "held" || f.approval.status === "applied";
}
