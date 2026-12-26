// Where any strategy may read public figures beside its venue's, listed as a venue lists its own.
// Nothing is traded there and no key goes there.
import { alternative } from "./alternative/public.ts";
import { deribit } from "./deribit/public.ts";
import type { VenueRequests } from "./types.ts";

export type PublicSource = Pick<VenueRequests, "hosts" | "publicPaths">;
export const SOURCES = { deribit, alternative } satisfies Record<string, PublicSource>;
