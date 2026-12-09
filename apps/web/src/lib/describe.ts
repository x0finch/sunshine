// One line per item, the same words the approval page shows above the passkey prompt.
export function describe(body: Record<string, unknown>): string {
  const strategy = String(body.strategy);
  if (typeof body.action !== "object" || body.action === null) return strategy;
  const action = body.action as {
    kind: string;
    order?: { side: string; size: string; instrument: string; price: string };
    price?: string;
  };
  if (action.order) {
    const o = action.order;
    return `${strategy} · ${action.kind} · ${o.side} ${o.size} ${o.instrument} @ ${o.price}`;
  }
  if (action.kind === "reprice") return `${strategy} · reprice @ ${action.price ?? ""}`;
  return `${strategy} · ${action.kind}`;
}
