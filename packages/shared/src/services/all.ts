// Everything a strategy may be connected to. A new one is added here and nowhere else in this package.
import { okx } from "./okx.ts";
import type { ServiceSpec } from "./spec.ts";
import { web } from "./web.ts";

export const SERVICES = { okx, web } satisfies Record<string, ServiceSpec>;
