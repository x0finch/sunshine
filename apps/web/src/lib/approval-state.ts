// How a human's approval of a strategy version or an order went, per
// contracts/approval_states.json: one derivation for the approvals list, the count beside 审批,
// and their tests. It says nothing of what runs or trades after.
import definition from "../../../../contracts/approval_states.json";

/** The latest receipt the signer wrote about a registration. */
export interface Decision {
  status: "held" | "applied" | "undone" | "refused";
  detail?: string;
  hold_ends?: string;
}

export type ApprovalId =
  | "waiting"
  | "holding"
  | "approved"
  | "undone"
  | "refused"
  | "rejected"
  | "closed";

export interface ApprovalFacts {
  rejected: boolean;
  signed: boolean;
  signer: "holding" | "released" | "undone" | "refused" | null;
  hold_ends: string | null;
  closed: { by: "superseded"; version: number } | { by: "expired" } | null;
  now: string | number;
}

export type ApprovalState =
  | { state: "holding"; left: number }
  | { state: "closed"; line: string }
  | { state: Exclude<ApprovalId, "holding" | "closed"> };

const STATES = definition.states as { id: ApprovalId; label: string; section: string }[];
export const LABEL = Object.fromEntries(STATES.map((s) => [s.id, s.label])) as Record<
  ApprovalId,
  string
>;
/** Whether a state is among the things the human has to do (else it is history). */
export const todo = (s: ApprovalState): boolean =>
  STATES.find((x) => x.id === s.state)?.section === "todo";

export function deriveApproval(f: ApprovalFacts): ApprovalState {
  if (f.rejected) return { state: "rejected" };
  if (f.signed) {
    if (f.signer === "undone") return { state: "undone" };
    if (f.signer === "refused") return { state: "refused" };
    const now = typeof f.now === "number" ? f.now : Date.parse(f.now);
    const ends = f.hold_ends === null ? NaN : Date.parse(f.hold_ends);
    if (f.signer === "holding" && ends > now) {
      return { state: "holding", left: Math.ceil((ends - now) / 1000) };
    }
    return { state: "approved" };
  }
  if (f.closed !== null) {
    return {
      state: "closed",
      line: f.closed.by === "superseded" ? `已被 v${f.closed.version} 取代` : "已过期",
    };
  }
  return { state: "waiting" };
}

/** Normalises what the signer last said of a signed version's enable. */
export function enableSigner(status: string | undefined): ApprovalFacts["signer"] {
  if (status === "held") return "holding";
  if (status === "applied") return "released";
  if (status === "undone") return "undone";
  if (status === "refused") return "refused";
  return null;
}

/** Normalises the signer's latest receipt on an approved order item. */
export function orderSigner(status: string | undefined, undone: boolean): ApprovalFacts["signer"] {
  if (undone || status === "voided") return "undone";
  if (status === "accepted") return "holding";
  if (status === "rejected") return "refused";
  if (status === "sent" || status === "working" || status === "filled" || status === "canceled")
    return "released";
  return null;
}
