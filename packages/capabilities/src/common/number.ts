import Decimal from "decimal.js";

Decimal.set({ precision: 40, toExpNeg: -40, toExpPos: 40 });

export { Decimal };

/** Without an exponent and without zeros at the end. */
export const plain = (value: Decimal): string => value.toFixed();
