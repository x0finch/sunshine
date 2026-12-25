// What the phone and the engine both do with a request to a venue: read out what it says, sign it,
// and check who signed it. The page that opens a trade key loads this, so nothing it leads to may
// lead to trading.ts or to another library; apps/engine/test/request.test.ts holds it to that.
import { okx } from "./okx/request.ts";
import { titleOf, type OrderSummary } from "./summary.ts";
import type { OrderRequest, VenueRequests } from "./types.ts";

export { headOf, linesOf, priceOf, sizeOf, titleOf, type OrderSummary } from "./summary.ts";
export type * from "./types.ts";
export { urlOf } from "./urls.ts";

/** The venues built into the platform. */
export const VENUES = { okx } satisfies Record<string, VenueRequests>;
export type VenueId = keyof typeof VENUES;
export const VENUE_IDS = Object.keys(VENUES) as VenueId[];
export const isVenue = (id: string): id is VenueId => Object.hasOwn(VENUES, id);
export const venueName = (id: string): string => (isVenue(id) ? VENUES[id].name : id);

interface Proposed {
  venue: string;
  request: OrderRequest;
}
/** An order's request in words, or null when this program does not understand all of it. */
export const summaryOf = ({ venue, request }: Proposed): OrderSummary | null =>
  isVenue(venue) ? VENUES[venue].summarizeOrder(request) : null;
export function titleOfOrder(proposed: Proposed): string {
  const summary = summaryOf(proposed);
  return summary === null ? "看不懂的订单" : titleOf(summary);
}
