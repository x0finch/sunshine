// What the count beside 审批 in the navigation says: what waits for the human there. Every
// pending order, and every strategy version an agent asked to have enabled, except a version a
// newer one of the same strategy has overtaken: that one is still listed, closed.
import { deriveApproval, enableSigner, type ApprovalState } from "./approval-state";
import type { EnableRequest } from "./enable-row";
import { readManifest } from "./manifest";

/** Whether a newer submitted version has closed the version the request names. */
export function overtaken(r: EnableRequest): boolean {
  const m = readManifest(r.body);
  // One the page cannot read is shown as such, and the human should look at it.
  if (m === null || m.id !== r.strategy) return false;
  return !r.latest;
}

/** Whether the human signed an enable for the version (an old live one counts as signed). */
export const signed = (r: EnableRequest): boolean => (r.approval ?? null) !== null || r.live;

/** How the human's approval of the version went (contracts/approval_states.json). */
export function versionApproval(r: EnableRequest, now: number): ApprovalState {
  return deriveApproval({
    rejected: r.rejected,
    signed: signed(r),
    signer: enableSigner(r.approval?.decision?.status),
    hold_ends: r.approval?.decision?.hold_ends ?? null,
    closed:
      overtaken(r) && r.version !== null ? { by: "superseded", version: r.version + 1 } : null,
    now,
  });
}

/** Whether the version still waits for the human to decide it. */
export const waits = (r: EnableRequest): boolean =>
  versionApproval(r, Date.now()).state === "waiting";

export function waitingCount(orders: readonly unknown[], requests: readonly EnableRequest[]) {
  return orders.length + requests.filter(waits).length;
}
