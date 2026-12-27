// How the engine does what packages/shared/src/capabilities.ts says that a strategy may be permitted.
// Nothing here is reached that its manifest does not grant.
import {
  methodsOf,
  type CapabilityId,
  type Exchange,
  type Method,
  type Permissions,
  type Scopes,
  type Sites,
} from "@sunshine/shared/capabilities";
import {
  VENUE_IDS,
  type SignedOrderRequest,
  type SubmitResult,
  type VenueId,
  type VenueKey,
} from "@sunshine/venues/request";
import { Refused } from "./util.ts";
import type { Venue, Venues, Web } from "./venue.ts";

/** The strategy's own read-only key, opened only when a read needs it. */
type OpenKey = () => Promise<VenueKey | null>;
interface Use<Scope> {
  scope: Scope;
  /** Where the method is under the capability. */
  path: string[];
  openKey: OpenKey;
}
type Direct<Scope> = (input: any[], use: Use<Scope>) => Promise<unknown>;
/** Runs only once the owner has signed, with exactly what they signed. */
type Approved = (signed: SignedOrderRequest) => Promise<SubmitResult>;
type Exchanges = Record<VenueId, { get: Direct<Exchange>; propose: Approved }>;
/** Each by the last word of its path. */
export type Capabilities = Exchanges & { web: { get: Direct<Sites> } };

const exchange = (venue: Venue): Exchanges[VenueId] => ({
  async get([path, query], { scope, openKey }) {
    const own = venue.isPrivate(path);
    const needs = own ? "account" : "market";
    // The platform's own key for it to look orders up with is not the strategy's to use.
    if (!scope.access.includes(needs))
      throw new Refused(
        `它没有声明要${own ? "看账户" : "读行情"}（permissions.${venue.id}.access 里没有 ${needs}），不能读 ${path}`,
      );
    const answer = await venue.fetchQuery({ path, query }, own ? await openKey() : null);
    return venue.trading.parseRead(answer);
  },
  propose: async (signed) => venue.trading.parseSubmitResult(await venue.submitOrder(signed)),
});

export const capabilitiesFor = (venues: Venues, web: Web): Capabilities => ({
  ...(Object.fromEntries(VENUE_IDS.map((id) => [id, exchange(venues[id])])) as Exchanges),
  web: { get: ([query], { scope, path }) => web.read(path[0]!, scope[path[0]!]!, query) },
});

/** The method a strategy asks for and what it gives to it. Raises Refused unless it was granted. */
export function asked(
  permissions: Permissions,
  path: unknown,
  given: unknown,
): { method: Method; input: unknown[] } {
  const said = JSON.stringify(path);
  const method = methodsOf(permissions).find((m) => JSON.stringify(m.path) === said);
  if (method === undefined) throw new Refused(`它的 manifest 没有写要用 ${said}`);
  const read = method.input.safeParse(given);
  if (!read.success)
    throw new Refused(
      `ctx.${method.path.join(".")}: ${read.error.issues.map((i) => i.message).join("; ")}`,
    );
  return { method, input: read.data };
}

/** Runs one that needs no approval. */
export function direct(
  capabilities: Capabilities,
  permissions: Permissions,
  { path: [id, ...path] }: Method,
  input: unknown[],
  openKey: OpenKey,
): Promise<unknown> {
  const of = capabilities[id as CapabilityId] as Record<string, Direct<unknown>>;
  const scope = permissions[id as keyof Scopes];
  return of[path.at(-1)!]!(input, { scope, path, openKey });
}
