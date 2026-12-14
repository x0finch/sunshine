// One line per item, in the words the signer's Telegram digest uses for the same order
// (apps/signer/src/zh.ts), so a human can read the two side by side.
const ACTION: Record<string, string> = {
  open: "开仓",
  close: "平仓",
  reprice: "改价",
  cancel: "撤单",
};
const SIDE: Record<string, string> = { buy: "买入", sell: "卖出" };

export function describe(body: Record<string, unknown>, name?: string): string {
  const { strategy, doing, where } = describeParts(body, name);
  if (doing === null) return strategy;
  return where === null ? `${strategy} ${doing}` : `${strategy} ${doing} ${where}`;
}

/**
 * The same words in parts, as the approval sheet sets them (#72 phone 3): the strategy, what it
 * does, then the contract and the price (null when the order names none).
 */
export function describeParts(
  body: Record<string, unknown>,
  /** What a person calls the strategy; its id when not given. */
  name?: string,
): {
  strategy: string;
  doing: string | null;
  where: string | null;
} {
  const strategy = name ?? String(body.strategy);
  if (typeof body.action !== "object" || body.action === null)
    return { strategy, doing: null, where: null };
  const action = body.action as {
    kind: string;
    order?: { side: string; size: string; instrument: string; price: string };
    price?: string;
  };
  // A kind or side this page has no word for is shown as written.
  const kind = ACTION[action.kind] ?? action.kind;
  if (action.order) {
    const o = action.order;
    return {
      strategy,
      doing: `${kind} ${SIDE[o.side] ?? o.side} ${o.size} 张`,
      where: `${o.instrument} @ ${o.price}`,
    };
  }
  if (action.kind === "reprice") return { strategy, doing: kind, where: `@ ${action.price ?? ""}` };
  return { strategy, doing: kind, where: null };
}
