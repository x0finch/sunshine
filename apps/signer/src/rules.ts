// The signer's own limits, checked again whatever the engine decided. They come from the
// deploy config for now; loosening them will need a human's approval verified here.
import { compareDecimal } from "./checks.ts";
import type { Order } from "./types.ts";

export interface Rules {
  /** Instrument id prefixes a strategy may trade, e.g. "BTC-USD-". */
  instruments: string[];
  /** Largest size of one order, in contracts. */
  maxSize: string;
  /** How far a limit price may sit on the unfavourable side of the mark, as a fraction. */
  priceBand: number;
}

export function checkOrder(order: Order, mark: string | null, rules: Rules): string | null {
  if (!rules.instruments.some((p) => order.instrument.startsWith(p))) {
    return `instrument ${order.instrument} is not allowed`;
  }
  if (compareDecimal(order.size, "0") <= 0) return "size must be positive";
  if (compareDecimal(order.size, rules.maxSize) > 0) {
    return `size ${order.size} exceeds ${rules.maxSize}`;
  }
  if (mark === null) return `no mark price for ${order.instrument}`;
  const price = Number(order.price);
  const m = Number(mark);
  if (!(price > 0) || !(m > 0)) return "price and mark must be positive";
  // Selling far below the mark or buying far above it gives value away.
  if (order.side === "sell" && price < m * (1 - rules.priceBand)) {
    return `sell at ${order.price} is too far below the mark ${mark}`;
  }
  if (order.side === "buy" && price > m * (1 + rules.priceBand)) {
    return `buy at ${order.price} is too far above the mark ${mark}`;
  }
  return null;
}
