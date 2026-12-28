// What the phone and the engine both do with a request to an exchange: read out what it says, sign it,
// and check who signed it. The page that opens a trade key loads this, so nothing it leads to may
// lead to trading.ts or to another library; apps/engine/test/request.test.ts holds it to that.
import { okx } from "./okx/request.ts";
import { titleOf, type OrderSummary } from "./summary.ts";
import type { OrderRequest, Signer } from "./types.ts";

export { headOf, linesOf, priceOf, sizeOf, titleOf, type OrderSummary } from "./summary.ts";
export type * from "./types.ts";
export { urlOf } from "./urls.ts";

/** Who reads and signs the requests of a service, by its name. Not in the list of services
 * itself: that needs a library, and this page may load none. */
export const SIGNERS = { okx } satisfies Record<string, Signer>;
export const signerOf = (service: string): Signer | null =>
  Object.hasOwn(SIGNERS, service) ? SIGNERS[service as keyof typeof SIGNERS] : null;
export const exchangeName = (service: string): string => signerOf(service)?.name ?? service;

interface Proposed {
  service: string;
  request: OrderRequest;
}
/** An order's request in words, or null when this program does not understand all of it. */
export const summaryOf = ({ service, request }: Proposed): OrderSummary | null =>
  signerOf(service)?.summarizeOrder(request) ?? null;
export const titleOfOrder = (proposed: Proposed): string => titleOf(summaryOf(proposed));
