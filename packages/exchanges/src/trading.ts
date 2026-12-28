// What only the engine asks of an exchange: to turn a strategy's intent into a request, and to say what
// the exchange answered. Nothing here sends anything, remembers anything or decides what happens next:
// the engine's services send and decide what follows.
import { okx as trades } from "./okx/trading.ts";
import { SIGNERS } from "./request.ts";
import type { Signer, Trader } from "./types.ts";

export { Decimal, plain } from "./number.ts";
export { Refused } from "./refused.ts";

export type Trading = Signer & Trader;
export const okx: Trading = { ...SIGNERS.okx, ...trades };
