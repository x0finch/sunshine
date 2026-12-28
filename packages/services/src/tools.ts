// What every service declares: its secrets, its tools and which secret each of them takes. Nothing of how
// it is done is loaded with it, so the pages and the back end read it too. A new service is added here,
// to run.ts and, when it takes a secret, to sign.ts.
import type { ServiceSpec } from "./common/spec.ts";
import { okx } from "./okx/tools.ts";
import { web } from "./web/tools.ts";

export { address, MOMENT, SECONDS_IN } from "./common/address.ts";
export {
  Orders,
  type InputOf,
  type OutputOf,
  type ServiceSpec,
  type ToolSpec,
} from "./common/spec.ts";

export const SPECS = { okx, web } satisfies Record<string, ServiceSpec>;
export type ServiceId = keyof typeof SPECS;
export type Specs = { [K in ServiceId]: (typeof SPECS)[K] };
