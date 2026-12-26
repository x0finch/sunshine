// Reads the public figures in SOURCES for a strategy, and nothing else.
import { SOURCES } from "@sunshine/shared/sources";
import type { Config } from "./config.ts";
import { nameOf, NoAnswer, Refused } from "./util.ts";
import type { Http } from "./venue.ts";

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
    if (!Object.hasOwn(SOURCES, address)) throw new Refused(`reading ${address} is not allowed`);
    const asked = SOURCES[address as keyof typeof SOURCES].safeParse(query);
    if (!asked.success)
      throw new Refused(
        `${address}: ${asked.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`,
      );
    const { host, pathname } = new URL(address);
    // A rehearsal has a stand-in for these too.
    const origin = this.#config.venueUrls[host] ?? `https://${host}`;
    const where = `${origin}${pathname}?${new URLSearchParams(asked.data).toString()}`;
    try {
      const r = await this.#http(where, {
        redirect: "manual",
        signal: AbortSignal.any([this.#stop, AbortSignal.timeout(SECONDS * 1000)]),
      });
      if (r.status !== 200) throw new NoAnswer(`${r.status} from ${host}`);
      return await r.json();
    } catch (e) {
      if (e instanceof NoAnswer) throw e;
      throw new NoAnswer(`${nameOf(e)} from ${host}`);
    }
  }
}
