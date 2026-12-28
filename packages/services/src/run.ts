// How every service does what it declares, for the engine alone. No service is told who calls it, and
// the engine calls them all alike.
import type { Service, Signs } from "./common/service.ts";
import { okx } from "./okx/run.ts";
import type { ServiceId, ServiceSpec, Specs } from "./tools.ts";
import { web } from "./web/run.ts";

export { KeyRefused, messageOf, NoAnswer, Refused } from "./common/errors.ts";
export { logger } from "./common/log.ts";
export type * from "./common/service.ts";

export const SERVICES: { readonly [K in ServiceId]: Service<Specs[K]> } = { okx, web };
/** One of them, whichever: its own types are let go of. */
export type AnyService = Pick<Service<ServiceSpec>, "title" | "reach"> & { signs: Signs | null };
export const serviceOf = (id: string): AnyService | null =>
  Object.hasOwn(SERVICES, id) ? SERVICES[id as ServiceId] : null;
