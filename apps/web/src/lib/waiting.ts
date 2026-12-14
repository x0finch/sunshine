// What the count beside 审批 in the navigation says: what waits for the human there. Every
// pending order, and every strategy version an agent asked to have enabled, except a version a
// newer one of the same strategy has overtaken: that one is still listed, closed.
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

/** Whether the version still waits for the human: the newest, neither signed nor rejected. */
export const waits = (r: EnableRequest): boolean => !overtaken(r) && !signed(r) && !r.rejected;

export function waitingCount(orders: readonly unknown[], requests: readonly EnableRequest[]) {
  return orders.length + requests.filter(waits).length;
}
