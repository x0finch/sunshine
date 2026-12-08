// The signer's own limits, checked again whatever the engine decided. The deploy config's
// rules are the ceiling; a strategy's passkey-signed registration may only narrow them
// (`limits`), and the tighter of the two always applies.
import { compareDecimal } from "./checks.ts";
import type { Order } from "./types.ts";

export interface Rules {
  /** Instrument id prefixes a strategy may trade, e.g. "BTC-USD-". */
  instruments: string[];
  /** Largest size of one order, in contracts. */
  maxSize: string;
  /** How far a limit price may sit on the unfavourable side of the mark, as a fraction. */
  priceBand: number;
  /** Most accepted items other than cancels per strategy and UTC day; none if absent. */
  maxOrdersPerDay?: number;
}

/** A strategy's own limits from its registration (contracts/schemas/registration.schema.json). */
export interface Limits {
  instruments?: string[];
  max_size?: string;
  price_band?: string;
  max_orders_per_day?: number;
}

export function checkOrder(
  order: Order,
  mark: string | null,
  rules: Rules,
  limits: Limits | null = null,
): string | null {
  if (!rules.instruments.some((p) => order.instrument.startsWith(p))) {
    return `instrument ${order.instrument} is not allowed`;
  }
  if (limits?.instruments !== undefined) {
    if (!limits.instruments.some((p) => order.instrument.startsWith(p))) {
      return `instrument ${order.instrument} is not in the strategy's limits`;
    }
  }
  if (compareDecimal(order.size, "0") <= 0) return "size must be positive";
  const maxSize =
    limits?.max_size !== undefined && compareDecimal(limits.max_size, rules.maxSize) < 0
      ? limits.max_size
      : rules.maxSize;
  if (compareDecimal(order.size, maxSize) > 0) {
    return `size ${order.size} exceeds ${maxSize}`;
  }
  if (mark === null) return `no mark price for ${order.instrument}`;
  const price = Number(order.price);
  const m = Number(mark);
  if (!(price > 0) || !(m > 0)) return "price and mark must be positive";
  const band =
    limits?.price_band === undefined
      ? rules.priceBand
      : Math.min(rules.priceBand, Number(limits.price_band));
  // Selling far below the mark or buying far above it gives value away.
  if (order.side === "sell" && price < m * (1 - band)) {
    return `sell at ${order.price} is too far below the mark ${mark}`;
  }
  if (order.side === "buy" && price > m * (1 + band)) {
    return `buy at ${order.price} is too far above the mark ${mark}`;
  }
  return null;
}

/** The tighter of the deploy rules' and the registration's daily cap, or null for none. */
export function dailyCap(rules: Rules, limits: Limits | null): number | null {
  const caps = [rules.maxOrdersPerDay, limits?.max_orders_per_day].filter(
    (c): c is number => c !== undefined,
  );
  return caps.length === 0 ? null : Math.min(...caps);
}
