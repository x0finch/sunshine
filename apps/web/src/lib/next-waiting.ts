// Where the human goes once they have acted on one approval: the next thing still waiting for
// them, of the same kind first, as Linear's inbox moves to the next notification.
import type { EnableRequest } from "./enable-row";
import { waits } from "./waiting";

export type Waiting = { kind: "order"; id: string } | { kind: "version"; hash: string };

const same = (a: Waiting, b: Waiting) =>
  a.kind === b.kind &&
  (a.kind === "order" ? a.id === (b as typeof a).id : a.hash === (b as typeof a).hash);

/** The next waiting item other than `here`; null when nothing else waits. */
export function nextWaiting(
  here: Waiting,
  orders: readonly { id: string }[],
  requests: readonly EnableRequest[],
): Waiting | null {
  const o: Waiting[] = orders.map((x) => ({ kind: "order", id: x.id }));
  // Oldest first, as the list reads them from the top of what waits.
  const v: Waiting[] = requests
    .filter(waits)
    .map((r) => ({ kind: "version" as const, hash: r.manifest }))
    .reverse();
  const order = here.kind === "order" ? [...o, ...v] : [...v, ...o];
  return order.find((w) => !same(w, here)) ?? null;
}
