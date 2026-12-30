// Every capability a strategy can use: its secrets, its tools and how each is done. The engine, the pages
// and the back end go by this list alone, and only the engine calls a tool. A new capability is added
// here and, when it takes a secret, to sign.ts, which is all the signing page loads.
import type { AnyCapability } from "./common/capability.ts";
import { okx } from "./okx/tools.ts";
import type { SIGNERS } from "./sign.ts";
import { web } from "./web/tools.ts";

export { address, MOMENT, SECONDS_IN } from "./common/address.ts";
export { KeyRefused, messageOf, NoAnswer, Refused } from "./common/errors.ts";
export { logger } from "./common/log.ts";
export { fillOf } from "./common/summary.ts";
export * from "./common/capability.ts";

/** The two lists are held together: a capability takes exactly the secrets its signer has, and one
 * that has no signer takes none. */
type WithSigner = { [K in keyof typeof SIGNERS]: { secrets: (typeof SIGNERS)[K]["secrets"] } };
type Without<Id extends string> = {
  [K in Exclude<Id, keyof typeof SIGNERS>]: { secrets: Record<string, never> };
};
export const CAPABILITIES = { okx, web } satisfies WithSigner & Without<"okx" | "web">;
export type CapabilityId = keyof typeof CAPABILITIES;
/** One of them, whichever: its own types are let go of. */
export const capabilityOf = (id: string): AnyCapability | null =>
  Object.hasOwn(CAPABILITIES, id) ? CAPABILITIES[id as CapabilityId] : null;
