// The one door to a venue: it reads what may be read and sends what the phone signed.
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

interface Asked {
  /** Whom it asks, as an error says it. */
  of: string;
  url: string;
  headers?: Record<string, string>;
  how?: BunFetchRequestInit;
}
/** Asks once. Raises NoAnswer when nothing readable came back, whatever became of the request. */
async function exchange(
  http: Http,
  stop: AbortSignal,
  { of, url, headers = {}, how = {} }: Asked,
): Promise<unknown> {
  try {
    const r = await http(url, {
      ...how,
      headers: { ...AGENT, ...headers },
      redirect: "manual",
      signal: AbortSignal.any([stop, AbortSignal.timeout(SECONDS * 1000)]),
    });
    if (r.status >= 500) throw new NoAnswer(`${r.status} from ${of}`);
    return await r.json();
  } catch (e) {
    if (e instanceof NoAnswer) throw e;
    throw new NoAnswer(`${nameOf(e)} from ${of}`);
  }
}

/** The venue `public`: it knows no site, has no key and trades nothing. It reads the addresses a
 * strategy's manifest lists, which the owner approved with that version. */
export class PublicVenue {
  readonly #config: Config;
  readonly #http: Http;
  readonly #stop: AbortSignal;

  constructor(config: Config, http: Http, stop: AbortSignal) {
    this.#config = config;
    this.#http = http;
    this.#stop = stop;
  }

  async read(urls: readonly string[], url: string, query: Query["query"]): Promise<unknown> {
    if (!urls.includes(url)) throw new Refused(`它的 manifest 没有写要读这个网址：${url}`);
    const { host, origin } = new URL(url);
    const words = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]));
    const where = (this.#config.venueUrls[host] ?? origin) + url.slice(origin.length);
    return exchange(this.#http, this.#stop, {
      of: host,
      url: words.size ? `${where}?${words.toString()}` : where,
    });
  }
}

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
    const { hosts, publicPaths } = this.trading;
    const own = this.isPrivate(path);
    if (!own && !under(path, publicPaths)) throw new Refused(`reading ${path} is not allowed`);
    if (!own) return this.#exchange({ url: urlOf(hosts, query), headers: {} });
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

  /** Nothing goes anywhere but to the venue's own hosts; a rehearsal has a stand-in for them. */
  #where(url: string): string {
    const { origin } = new URL(url);
    if (!Object.values(this.trading.hosts).includes(origin))
      throw new Refused(`${origin} is not ${this.id}`);
    return (this.#config.venueUrls[this.id] ?? origin) + url.slice(origin.length);
  }

  async #exchange({ url, headers }: Signed, how: BunFetchRequestInit = {}): Promise<unknown> {
    const demo = this.#config.demo ? this.trading.demoHeaders : {};
    return exchange(this.#http, this.#stop, {
      ...{ of: this.id, url: this.#where(url), how },
      headers: { ...headers, ...demo },
    });
  }
}
export type Venues = Record<VenueId, Venue>;
/** Every venue built in. */
export const venuesFor = (make: (id: VenueId) => Venue): Venues =>
  Object.fromEntries(VENUE_IDS.map((id) => [id, make(id)])) as Venues;
