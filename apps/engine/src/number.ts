import Decimal from "decimal.js";

Decimal.set({ precision: 40, toExpNeg: -40, toExpPos: 40 });

export type { Decimal };
/** An amount as a package writes it, or null when it is none. */
export function amount(text: unknown): Decimal | null {
  if (typeof text !== "string" && typeof text !== "number") return null;
  try {
    const value = new Decimal(text);
    return value.isFinite() ? value : null;
  } catch {
    return null;
  }
}
/** The other way round: without an exponent and without zeros at the end. */
export const plain = (value: Decimal): string => value.toFixed();
