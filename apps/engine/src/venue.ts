// The one door to a venue: it reads what may be read and sends what the phone signed.
import { SOURCES, type PublicSource } from "@sunshine/venues/public";
import {
  urlOf,
  VENUE_IDS,
  type Query,
  type Signed,
  type SignedOrderRequest,
  type SignedQuery,
  type VenueId,
  type VenueKey,
} from "@sunshine/venues/request";
import { TRADING, type Trading } from "@sunshine/venues/trading";
import type { Config } from "./config.ts";
import { iso, nameOf, NoAnswer, Refused } from "./util.ts";

export type Http = (url: string, init?: BunFetchRequestInit) => Promise<Response>;

// OKX answers a client it does not know with 403.
const AGENT = { "user-agent": "Mozilla/5.0 (compatible; sunshine)" };
const SECONDS = 10;

const under = (path: string, places: readonly string[]): boolean =>
  /^\/[\w./-]*$/.test(path) &&
  !path.includes("..") &&
  !path.includes("//") &&
  places.some((p) => path === p || path.startsWith(`${p}/`));

export class Venue {
  readonly id: VenueId;
  readonly trading: Trading;
  readonly #config: Config;
  readonly #http: Http;
  readonly #now: () => Date;
  readonly #stop: AbortSignal;

  constructor(id: VenueId, config: Config, http: Http, now: () => Date, stop: AbortSignal) {
    this.id = id;
    this.trading = TRADING[id];
    this.#config = config;
    this.#http = http;
    this.#now = now;
    this.#stop = stop;
  }

  /** Whether a path is read with a key: its answer is about the owner's account. */
  isPrivate(path: string): boolean {
    return under(path, this.trading.privatePaths);
  }

  /** A GET of what may be read; what is private with this read-only key. */
  async fetchQuery(query: Query, key: VenueKey | null): Promise<unknown> {
    const { path } = query;
    if (!this.isPrivate(path)) {
      const from = Object.entries<PublicSource>({ [this.id]: this.trading, ...SOURCES }).find(
        ([, { publicPaths }]) => under(path, publicPaths),
      );
      if (from === undefined) throw new Refused(`reading ${path} is not allowed`);
      const [id, { hosts }] = from;
      return this.#exchange({ url: urlOf(hosts, query), headers: {} }, {}, id, hosts);
    }
    if (key === null) throw new Refused(`no read-only key to read ${path} with`);
    return this.fetchSigned(await this.trading.signQuery(query, key, iso(this.#now())));
  }

  fetchSigned({ url, headers }: SignedQuery): Promise<unknown> {
    return this.#exchange({ url, headers });
  }

  /** Sends what the phone signed, once. Raises NoAnswer when it may have arrived. */
  submitOrder({ method, url, headers, body }: SignedOrderRequest): Promise<unknown> {
    // A connection of its own: on a used one that the venue just closed, a client may send again
    // by itself.
    const how = { method, body, keepalive: false };
    return this.#exchange(
      { url, headers: { "content-type": "application/json", ...headers } },
      how,
    );
  }

  /** Nothing goes anywhere but to the hosts listed; a rehearsal has a stand-in for them. */
  #where(url: string, id: string, hosts: Record<string, string>): string {
    const { origin } = new URL(url);
    if (!Object.values(hosts).includes(origin)) throw new Refused(`${origin} is not ${id}`);
    return (this.#config.venueUrls[id] ?? origin) + url.slice(origin.length);
  }

  async #exchange(
    { url, headers }: Signed,
    how: BunFetchRequestInit = {},
    id: string = this.id,
    hosts: Record<string, string> = this.trading.hosts,
  ): Promise<unknown> {
    const where = this.#where(url, id, hosts);
    try {
      const r = await this.#http(where, {
        ...how,
        headers: {
          ...AGENT,
          ...headers,
          ...(this.#config.demo && id === this.id ? this.trading.demoHeaders : {}),
        },
        redirect: "manual",
        signal: AbortSignal.any([this.#stop, AbortSignal.timeout(SECONDS * 1000)]),
      });
      if (r.status >= 500) throw new NoAnswer(`${r.status} from ${id}`);
      return await r.json();
    } catch (e) {
      if (e instanceof NoAnswer) throw e;
      throw new NoAnswer(`${nameOf(e)} from ${id}`);
    }
  }
}
export type Venues = Record<VenueId, Venue>;
/** Every venue built in. */
export const venuesFor = (make: (id: VenueId) => Venue): Venues =>
  Object.fromEntries(VENUE_IDS.map((id) => [id, make(id)])) as Venues;
