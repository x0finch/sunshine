// Where a strategy may read public figures beside its venue's. Nothing is traded there and no key
// goes there; one that is to be traded on belongs in request.ts and trading.ts. The query is held to
// what each path takes, so that nothing a strategy knows of the account can be put in it.
import type { z } from "zod";
import { alternative } from "./alternative/public.ts";
import { deribit } from "./deribit/public.ts";

export interface Feed {
  host: string;
  paths: Record<string, z.ZodObject>;
}
const FEEDS: readonly Feed[] = [deribit, alternative];
/** What each address takes. */
export const ADDRESSES: ReadonlyMap<string, z.ZodObject> = new Map(
  FEEDS.flatMap(({ host, paths }) =>
    Object.entries(paths).map(([path, takes]) => [host + path, takes] as const),
  ),
);
