// What the phone and the engine both do with a request to an exchange: read out what it says, sign it,
// and check who signed it. The page that opens a trade key loads this, so nothing it leads to may
// lead to the rest of a capability or to another library; apps/engine/test/request.test.ts holds it to that.
import { okx } from "./okx/sign.ts";
import { titleOf, type OrderSummary } from "./common/summary.ts";
import type { OrderRequest, SecretSpec, Signer } from "./common/signer.ts";

export { headOf, linesOf, priceOf, sizeOf, titleOf, type OrderSummary } from "./common/summary.ts";
export type * from "./common/signer.ts";
export { urlOf } from "./common/urls.ts";

/** Who reads and signs the requests of a capability, by its name. Not in the list of capabilities
 * itself: that needs a library, and this page may load none. */
export const SIGNERS = { okx } satisfies Record<string, Signer>;
export const signerOf = (capability: string): Signer | null =>
  Object.hasOwn(SIGNERS, capability) ? SIGNERS[capability as keyof typeof SIGNERS] : null;
export const exchangeName = (capability: string): string =>
  signerOf(capability)?.name ?? capability;

/** One of a capability's keys, by the name the capability gave it. */
export const secretOf = (capability: string, secret: string): SecretSpec | null => {
  const secrets = signerOf(capability)?.secrets ?? {};
  return Object.hasOwn(secrets, secret) ? secrets[secret]! : null;
};
/** What sort of key it is, for where the exchange is named already: "交易" of "OKX 交易密钥". */
export const secretWord = (capability: string, secret: string): string => {
  const title = secretOf(capability, secret)?.title ?? secret;
  return title.replace(`${exchangeName(capability)} `, "").replace(/密钥$/, "");
};

interface Proposed {
  capability: string;
  request: OrderRequest;
}
/** An order's request in words, or null when this program does not understand all of it. */
export const summaryOf = ({ capability, request }: Proposed): OrderSummary | null =>
  signerOf(capability)?.summarizeOrder(request) ?? null;
export const titleOfOrder = (proposed: Proposed): string => titleOf(summaryOf(proposed));
