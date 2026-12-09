// One line per item, in the words the signer's Telegram digest uses for the same order
// (apps/signer/src/zh.ts), so a human can read the two side by side.
const ACTION: Record<string, string> = {
  open: "开仓",
  close: "平仓",
  reprice: "改价",
  cancel: "撤单",
};
const SIDE: Record<string, string> = { buy: "买入", sell: "卖出" };

export function describe(body: Record<string, unknown>): string {
  const strategy = String(body.strategy);
  if (typeof body.action !== "object" || body.action === null) return strategy;
  const action = body.action as {
    kind: string;
    order?: { side: string; size: string; instrument: string; price: string };
    price?: string;
  };
  // A kind or side this page has no word for is shown as written.
  const kind = ACTION[action.kind] ?? action.kind;
  if (action.order) {
    const o = action.order;
    return `${strategy} · ${kind} ${SIDE[o.side] ?? o.side} ${o.size} 张 ${o.instrument} @ ${o.price}`;
  }
  if (action.kind === "reprice") return `${strategy} · ${kind} @ ${action.price ?? ""}`;
  return `${strategy} · ${kind}`;
}
