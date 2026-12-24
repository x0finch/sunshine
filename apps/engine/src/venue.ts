// The one door to the exchange: it reads what may be read and sends what the phone signed.
import { ALGORITHMS, type VenueKey } from "@sunshine/shared/algorithms";
import type { VenueRequest } from "@sunshine/shared/records";
import { VENUES } from "@sunshine/shared/venues";
import type { Config } from "./config.ts";
import { HOST, WINDOW, type Answer, type Where } from "./okx.ts";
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
  readonly algorithm = ALGORITHMS[VENUES.okx.algorithm]!;
  readonly #config: Config;
  readonly #http: Http;
  readonly #now: () => Date;
  readonly #stop: AbortSignal;

  constructor(config: Config, http: Http, now: () => Date, stop: AbortSignal) {
    this.#config = config;
    this.#http = http;
    this.#now = now;
    this.#stop = stop;
  }

  /** Whether a path is read with a key: its answer is about the owner's account. */
  isPrivate(path: string): boolean {
    return under(path, VENUES.okx.private);
  }

  /** A GET of what may be read; what is private with this read-only key. */
  async read({ path, query }: Where, key: VenueKey | null): Promise<Answer> {
    const own = this.isPrivate(path);
    if (!own && !under(path, VENUES.okx.public))
      throw new Refused(`reading ${path} is not allowed`);
    const words = new URLSearchParams(
      Object.entries(query).map(([k, v]) => [k, String(v)]),
    ).toString();
    const full = words ? `${path}?${words}` : path;
    if (!own) return this.fetch(full, {});
    if (key === null) throw new Refused(`no read-only key to read ${path} with`);
    const asked = { method: "GET", path: full, body: "" };
    return this.fetch(full, await this.algorithm.sign(key, iso(this.#now()), asked));
  }

  fetch(full: string, signed: Record<string, string>): Promise<Answer> {
    return this.#exchange(full, { headers: signed });
  }

  async #exchange(full: string, how: BunFetchRequestInit): Promise<Answer> {
    const headers = {
      ...AGENT,
      ...(how.headers as Record<string, string>),
      ...(this.#config.demo ? this.algorithm.demo : {}),
    };
    try {
      const r = await this.#http((this.#config.venueUrls.okx ?? HOST) + full, {
        ...how,
        headers,
        redirect: "manual",
        signal: AbortSignal.any([this.#stop, AbortSignal.timeout(SECONDS * 1000)]),
      });
      if (r.status >= 500) throw new NoAnswer(`${r.status} from okx`);
      return (await r.json()) as Answer;
    } catch (e) {
      if (e instanceof NoAnswer) throw e;
      throw new NoAnswer(`${nameOf(e)} from okx`);
    }
  }

  /** Sends what the phone signed, once. Raises NoAnswer when it may have arrived. */
  send(request: VenueRequest, signed: Record<string, string>, at: string): Promise<Answer> {
    return this.#exchange(request.path, {
      method: "POST",
      body: request.body,
      headers: {
        "content-type": "application/json",
        ...signed,
        ...this.algorithm.deadline(at, WINDOW),
      },
      // A connection of its own: on a used one that the venue just closed, a client may send again
      // by itself.
      keepalive: false,
    });
  }
}
