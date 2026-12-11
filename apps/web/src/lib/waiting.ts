// What the count beside 审批 in the navigation says: what waits for the human there. Every
// pending order, and every strategy version an agent asked to have enabled, except a version a
// later approval has overtaken: that one is still listed, but nothing can be approved from it.
import type { EnableRequest } from "./enable-row";
import { readManifest } from "./manifest";

/** Whether a later approval has overtaken the version the request names. */
export function overtaken(r: EnableRequest): boolean {
  const m = readManifest(r.body);
  // One the page cannot read is shown as such, and the human should look at it.
  if (m === null || m.id !== r.strategy) return false;
  return r.approvedManifest !== r.manifest && m.previous !== r.approvedManifest;
}

export function waitingCount(orders: readonly unknown[], requests: readonly EnableRequest[]) {
  return orders.length + requests.filter((r) => !overtaken(r)).length;
}
