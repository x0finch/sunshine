// The one door to a venue: it reads what may be read and sends what the phone signed.
import { lookup } from "node:dns/promises";
import { BlockList, isIPv6 } from "node:net";
import { MOMENT, SECONDS_IN, type Manifest } from "@sunshine/shared/package";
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
/** The most of an answer that is read: more would take the engine's memory. */
export const MAX_ANSWER = 4 << 20;

const plainPath = (path: string): boolean =>
  /^\/[\w./-]*$/.test(path) && !path.includes("..") && !path.includes("//");
const under = (path: string, places: readonly string[]): boolean =>
  plainPath(path) && places.some((p) => path === p || path.startsWith(`${p}/`));

/** What no public site has for an address: the engine's own network and machine, and what leads back
 * to them. */
const INTERNAL = new BlockList();
for (const [net, bits] of [
  ...([
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
  ] as const),
  ...([
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
  ] as const),
  ...([
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
  ] as const),
  ...([
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 3],
  ] as const),
] as const)
  INTERNAL.addSubnet(net, bits, "ipv4");
/** Only what is given out for the internet at large, less what carries an IPv4 address inside. */
const GLOBAL = new BlockList();
GLOBAL.addSubnet("2000::", 3, "ipv6");
for (const [net, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  INTERNAL.addSubnet(net, bits, "ipv6");
export const isPublic = (address: string): boolean =>
  isIPv6(address)
    ? GLOBAL.check(address, "ipv6") && !INTERNAL.check(address, "ipv6")
    : !INTERNAL.check(address, "ipv4");

/** Every address of a name, those to try first in front. */
export type Resolve = (host: string) => Promise<string[]>;
export const resolve: Resolve = async (host) =>
  (await lookup(host, { all: true, order: "ipv4first" })).map((a) => a.address);

async function textOf(r: Response, of: string): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (r.body ?? []) as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > MAX_ANSWER) throw new NoAnswer(`more than ${MAX_ANSWER >> 20} MB from ${of}`);
    parts.push(part);
  }
  return Buffer.concat(parts).toString();
}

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
    return JSON.parse(await textOf(r, of)) as unknown;
  } catch (e) {
    if (e instanceof NoAnswer) throw e;
    throw new NoAnswer(`${nameOf(e)} from ${of}`);
  }
}

type Site = Manifest["permissions"]["web"][string];

/** The rest of the internet: it knows no site and has no key. It reads the addresses a strategy's
 * manifest lists, which the owner approved with that version. */
export class Web {
  readonly #config: Config;
  readonly #http: Http;
  readonly #now: () => Date;
  readonly #stop: AbortSignal;
  readonly #resolve: Resolve;

  constructor(config: Config, http: Http, now: () => Date, stop: AbortSignal, resolve: Resolve) {
    this.#config = config;
    this.#http = http;
    this.#now = now;
    this.#stop = stop;
    this.#resolve = resolve;
  }

  #filled(value: string | number): string {
    const [whole, n, unit] = MOMENT.exec(String(value)) ?? [];
    if (whole === undefined) return String(value);
    const back = n === undefined ? 0 : Number(n) * SECONDS_IN[unit as keyof typeof SECONDS_IN];
    return String(this.#now().getTime() - back * 1000);
  }

  /** `given` is what the strategy's code fills in, of what the manifest leaves to it. */
  async read(name: string, site: Site | undefined, given: Query["query"]): Promise<unknown> {
    if (site === undefined) throw new Refused(`它的 manifest 没有写要读这个网址：${name}`);
    const { url, query, vary } = site;
    for (const word of Object.keys(given))
      if (vary !== null && !vary.includes(word))
        throw new Refused(`manifest 的 ${name} 没有写 ${word} 可以由代码填`);
    const { host, hostname, origin } = new URL(url);
    const words = new URLSearchParams([
      ...Object.entries(query).map(([k, v]) => [k, this.#filled(v)]),
      ...Object.entries(given).map(([k, v]) => [k, String(v)]),
    ]);
    const rest = url.slice(origin.length) + (words.size ? `?${words.toString()}` : "");
    const standIn = this.#config.venueUrls[host];
    if (standIn !== undefined)
      return exchange(this.#http, this.#stop, { of: host, url: standIn + rest });
    let found: string[];
    try {
      found = await this.#resolve(hostname);
    } catch (e) {
      throw new NoAnswer(`${nameOf(e)} from ${host}`);
    }
    const address = found[0];
    if (address === undefined || !found.every(isPublic))
      throw new Refused(`${host} 指向内部地址，不能读`);
    // Asked at the address that was looked at: by its name it could be found elsewhere a moment later.
    // On a connection of its own, since two sites may share an address.
    return exchange(this.#http, this.#stop, {
      of: host,
      url: `https://${isIPv6(address) ? `[${address}]` : address}${rest}`,
      headers: { host },
      how: { tls: { serverName: hostname }, keepalive: false },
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
    return plainPath(path) && this.trading.privatePaths.includes(path);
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
