// What only the engine asks of a venue: to turn a strategy's intent into a request, and to say what
// the venue answered. Nothing here sends anything, remembers anything or decides what happens next:
// the engine's venue.ts sends and its orders.ts decides, the same for every venue.
import { okx } from "./okx/trading.ts";
import { VENUES, type VenueId } from "./request.ts";
import type { VenueRequests, VenueTrading } from "./types.ts";

export { Decimal, plain } from "./number.ts";
export { Refused } from "./refused.ts";

export type Trading = VenueRequests & VenueTrading;
export const TRADING: Record<VenueId, Trading> = { okx: { ...VENUES.okx, ...okx } };
