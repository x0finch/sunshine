// What the phone and the engine both do with a request to an exchange: read out what it says, sign it,
// and check who signed it. The page that opens a trade key loads this, so nothing it leads to may
// lead to the rest of a service or to another library; apps/engine/test/request.test.ts holds it to that.
import { okx } from "./okx/sign.ts";
import { titleOf, type OrderSummary } from "./common/summary.ts";
import type { OrderRequest, SecretSpec, Signer } from "./common/signer.ts";

export { headOf, linesOf, priceOf, sizeOf, titleOf, type OrderSummary } from "./common/summary.ts";
export type * from "./common/signer.ts";
export { urlOf } from "./common/urls.ts";

/** Who reads and signs the requests of a service, by its name. Not in the list of services
 * itself: that needs a library, and this page may load none. */
export const SIGNERS = { okx } satisfies Record<string, Signer>;
export const signerOf = (service: string): Signer | null =>
  Object.hasOwn(SIGNERS, service) ? SIGNERS[service as keyof typeof SIGNERS] : null;
export const exchangeName = (service: string): string => signerOf(service)?.name ?? service;

/** One of a service's keys, by the name the service gave it. */
export const secretOf = (service: string, secret: string): SecretSpec | null => {
  const secrets = signerOf(service)?.secrets ?? {};
  return Object.hasOwn(secrets, secret) ? secrets[secret]! : null;
};
/** What sort of key it is, for where the exchange is named already: "交易" of "OKX 交易密钥". */
export const secretWord = (service: string, secret: string): string => {
  const title = secretOf(service, secret)?.title ?? secret;
  return title.replace(`${exchangeName(service)} `, "").replace(/密钥$/, "");
};

interface Proposed {
  service: string;
  request: OrderRequest;
}
/** An order's request in words, or null when this program does not understand all of it. */
export const summaryOf = ({ service, request }: Proposed): OrderSummary | null =>
  signerOf(service)?.summarizeOrder(request) ?? null;
export const titleOfOrder = (proposed: Proposed): string => titleOf(summaryOf(proposed));
