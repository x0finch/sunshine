// The one door to the outside for every service: where each may go, how long and how much it may
// take. What is asked there, only the service knows.
import { lookup } from "node:dns/promises";
import { BlockList, isIPv6 } from "node:net";
import type { Asking, Net, Reach } from "@sunshine/services/run";
import type { Config } from "./config.ts";
import { nameOf, NoAnswer, Refused } from "./util.ts";

export type Http = (url: string, init?: BunFetchRequestInit) => Promise<Response>;

// OKX answers a client it does not know with 403.
const AGENT = { "user-agent": "Mozilla/5.0 (compatible; sunshine)" };
const SECONDS = 10;
/** The most of an answer that is read: more would take the engine's memory. */
export const MAX_ANSWER = 4 << 20;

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
export const resolve: Resolve = async (host) => {
  const found = await lookup(host, { all: true, order: "ipv4first" });
  return found.map((a) => a.address);
};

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
async function ask(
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
    const text = await textOf(r, of);
    return JSON.parse(text) as unknown;
  } catch (e) {
    if (e instanceof NoAnswer) throw e;
    throw new NoAnswer(`${nameOf(e)} from ${of}`);
  }
}

export class Door {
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

  /** The way out of one service, to where it may go and nowhere else. */
  for(service: string, reach: Reach): Net {
    return {
      now: this.#now,
      fetch: async (url, asked = {}) => {
        const { method = "GET", headers = {}, body } = asked;
        const { origin } = new URL(url);
        const way = reach === "public" ? await this.#outside(url) : this.#own(service, reach, url);
        // Each that sends something has a connection of its own: on a used one that the other side
        // just closed, a client may send again by itself.
        const sends = method === "POST";
        const typed: Asking["headers"] = sends ? { "content-type": "application/json" } : {};
        return ask(this.#http, this.#stop, {
          of: reach === "public" ? new URL(origin).host : service,
          url: way.url,
          headers: { ...typed, ...headers, ...way.headers },
          how: { ...way.how, ...(sends ? { method, body, keepalive: false } : {}) },
        });
      },
    };
  }

  /** A service of its own hosts; a rehearsal has a stand-in for them. */
  #own(service: string, { origins, demoHeaders }: Exclude<Reach, "public">, url: string): Way {
    const { origin } = new URL(url);
    if (!origins.includes(origin)) throw new Refused(`${origin} is not ${service}`);
    const at = this.#config.standIns[service] ?? origin;
    const headers = this.#config.demo ? demoHeaders : {};
    return { url: at + url.slice(origin.length), headers };
  }

  /** Any public address, and nothing of the engine's own network behind its name. */
  async #outside(url: string): Promise<Way> {
    const { host, hostname, origin } = new URL(url);
    const rest = url.slice(origin.length);
    const standIn = this.#config.standIns[host];
    if (standIn !== undefined) return { url: standIn + rest };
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
    return {
      url: `https://${isIPv6(address) ? `[${address}]` : address}${rest}`,
      headers: { host },
      how: { tls: { serverName: hostname }, keepalive: false },
    };
  }
}
interface Way {
  url: string;
  headers?: Record<string, string>;
  how?: BunFetchRequestInit;
}
