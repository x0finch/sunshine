// A strategy's state, defined once in contracts/strategy_states.json and derived here from
// facts already in the databases, the signer's receipts among them; the supervisor derives
// the same states in Python, and both reproduce contracts/vectors/strategy_state.json.
// Nothing stores it.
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
  /** The slots it waits for; empty in any other state. */
  slots: string[];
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
  /** Enable requests, each with the `previous` of the manifest it names. */
  requests: { manifest: string; previous: string | null; requestedAt: string }[];
  /** The latest registration; `manifest` is the hash it enables or takes off. */
  registration: {
    action: "enable" | "disable";
    manifest: string;
    submittedAt: string;
    decision: Decision | null;
  } | null;
  /** The signer's word on the registration the supervisor applied for the approved manifest. */
  approval: Decision | null;
  readSlots: string[];
  /** Read slots with a key request version 2 key; they count only for a slot never bound. */
  readKeys: string[];
  /** Each read slot ever bound to a library key: whether that binding is in force. */
  readBindings: Record<string, boolean>;
  tradeSlots: string[];
  /** The signer's key receipts naming the strategy, oldest first. */
  tradeReceipts: KeyReceipt[];
}

/** A receipt the signer wrote about a key request or key binding for one trade slot. */
export interface KeyReceipt {
  slot: string;
  status: "held" | "applied" | "undone" | "refused";
  detail?: string;
}

/** A slot once bound uses only its binding; one never bound, its version 2 key. */
export function readKeyInUse(f: Pick<StateFacts, "readKeys" | "readBindings">, slot: string) {
  const bound = f.readBindings[slot];
  return bound === undefined ? f.readKeys.includes(slot) : bound;
}

/**
 * Whether the latest receipt that applied a key to the slot or ended its binding applied one;
 * a hold, a refusal or an undo in the hold changes nothing.
 */
export function tradeKeyInUse(receipts: KeyReceipt[], slot: string): boolean {
  let last: string | null = null;
  for (const r of receipts) {
    if (r.slot !== slot) continue;
    if (r.status === "applied" || (r.status === "undone" && (r.detail ?? "").startsWith("unbound")))
      last = r.status;
  }
  return last === "applied";
}

const at = (iso: string) => Date.parse(iso);

export function deriveState(f: StateFacts): StrategyState {
  const open = f.requests.filter((r) => r.manifest !== f.approved && r.previous === f.approved);
  // Only an enable's decision changes what the strategy is: a disable is off at once.
  const enable = f.registration?.action === "enable" ? f.registration : null;
  const decided = enable?.decision ?? null;
  const refused = (d: Decision): StrategyState =>
    d.detail === undefined
      ? { state: "refused", slots: [] }
      : { state: "refused", slots: [], reason: d.detail };
  if (decided?.status === "held") {
    return decided.hold_ends === undefined
      ? { state: "held", slots: [] }
      : { state: "held", slots: [], hold_ends: decided.hold_ends };
  }
  if (f.enabled && f.approved !== null) {
    if (f.approval?.status === "undone") return { state: "taken_off", slots: [] };
    if (f.approval?.status === "refused") return refused(f.approval);
    const missing = [
      ...f.readSlots.filter((s) => !readKeyInUse(f, s)),
      ...f.tradeSlots.filter((s) => !tradeKeyInUse(f.tradeReceipts, s)),
    ];
    if (missing.length > 0) return { state: "waiting_for_keys", slots: missing };
    return { state: open.length > 0 ? "new_version" : "running", slots: [] };
  }
  if (
    enable !== null &&
    decided?.status === "refused" &&
    !open.some((r) => at(r.requestedAt) > at(enable.submittedAt))
  ) {
    return refused(decided);
  }
  if (open.length > 0) return { state: "enable_requested", slots: [] };
  return { state: f.approved !== null ? "taken_off" : "draft", slots: [] };
}

/** Each state's one Chinese label, from the contract. */
export const LABEL = Object.fromEntries(definition.states.map((s) => [s.id, s.label])) as Record<
  StateId,
  string
>;

const clock = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;

/** What the console shows for a state: its label, then the slots, the hold's end or the reason. */
export function stateText(s: StrategyState): string {
  if (s.slots.length > 0) return `${LABEL[s.state]}：${s.slots.join(", ")}`;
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
