// Every service a strategy can use: its secrets, its tools and how each is done. The engine, the pages
// and the back end go by this list alone, and only the engine calls a tool. A new service is added
// here and, when it takes a secret, to sign.ts, which is all the signing page loads.
import type { AnyService } from "./common/tool.ts";
import { okx } from "./okx/tools.ts";
import { web } from "./web/tools.ts";

export { address, MOMENT, SECONDS_IN } from "./common/address.ts";
export { KeyRefused, messageOf, NoAnswer, Refused } from "./common/errors.ts";
export { logger } from "./common/log.ts";
export { fillOf } from "./common/summary.ts";
export * from "./common/tool.ts";

export const SERVICES = { okx, web };
export type ServiceId = keyof typeof SERVICES;
/** One of them, whichever: its own types are let go of. */
export const serviceOf = (id: string): AnyService | null =>
  Object.hasOwn(SERVICES, id) ? SERVICES[id as ServiceId] : null;
