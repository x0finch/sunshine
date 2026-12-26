// Reads for a strategy what packages/venues lists as public figures, and nothing else.
import { ADDRESSES } from "@sunshine/venues/public";
import type { Config } from "./config.ts";
import { ask, type Http } from "./http.ts";
import { Refused } from "./util.ts";

const SECONDS = 20;
export const isPublic = (path: string): boolean => path.startsWith("https://");

export class Public {
  readonly #config: Config;
  readonly #http: Http;
  readonly #stop: AbortSignal;
  constructor(config: Config, http: Http, stop: AbortSignal) {
    this.#config = config;
    this.#http = http;
    this.#stop = stop;
  }

  async read(address: string, query: Record<string, unknown>): Promise<unknown> {
    const takes = ADDRESSES.get(address);
    if (takes === undefined) throw new Refused(`reading ${address} is not allowed`);
    const asked = takes.safeParse(query);
    if (!asked.success) {
      const why = asked.error.issues.map((i) => `${i.path.join(".")} ${i.message}`);
      throw new Refused(`${address}: ${why.join("; ")}`);
    }
    const { host, origin, pathname } = new URL(address);
    const words = new URLSearchParams(asked.data as Record<string, string>);
    // A rehearsal has a stand-in for these too.
    const where = `${this.#config.venueUrls[host] ?? origin}${pathname}?${words.toString()}`;
    return ask(this.#http, where, { of: host, seconds: SECONDS, stop: this.#stop });
  }
}
