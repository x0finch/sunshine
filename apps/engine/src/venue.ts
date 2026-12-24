// The venues: their packages say what to send and how to read it; the engine alone sends.
import { ALGORITHMS, type Algorithm, type VenueKey } from "@sunshine/shared/algorithms";
import type { VenueManifest } from "@sunshine/shared/package";
import type { VenueRequest } from "@sunshine/shared/records";
import type { Box } from "./box.ts";
import type { Config } from "./config.ts";
import { iso, nameOf, NoAnswer, Refused } from "./util.ts";

export type Http = (url: string, init?: BunFetchRequestInit) => Promise<Response>;
export type GetVenue = (name: string) => Promise<Venue>;
export interface Where {
  path: string;
  query: Record<string, unknown>;
}

// OKX answers a client it does not know with 403.
const AGENT = { "user-agent": "Mozilla/5.0 (compatible; sunshine)" };
const SECONDS = 10;

const object = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export class Venue {
  readonly version: string;
  readonly manifest: VenueManifest;
  readonly box: Pick<Box, "call" | "over" | "stop">;
  readonly algorithm: Algorithm;
  readonly #config: Config;
  readonly #http: Http;
  readonly #now: () => Date;
  readonly #stop: AbortSignal;
  readonly #base: string;

  constructor(
    config: Config,
    http: Http,
    version: string,
    manifest: VenueManifest,
    box: Venue["box"],
    now: () => Date,
    stop: AbortSignal,
  ) {
    this.version = version;
    this.manifest = manifest;
    this.box = box;
    this.algorithm = ALGORITHMS[manifest.algorithm]!;
    this.#config = config;
    this.#http = http;
    this.#now = now;
    this.#stop = stop;
    this.#base = config.venueUrls[manifest.id] ?? manifest[config.demo ? "demo" : "live"];
  }

  get window(): number {
    return this.manifest.window;
  }

  /** A function of the package. Raises Refused with the package's own reason. */
  async ask(name: string, ...args: unknown[]): Promise<unknown> {
    return (await this.box.call(name, args, { seconds: SECONDS })).value;
  }
  /** The same, for one that answers with an object. */
  async askFor(name: string, ...args: unknown[]): Promise<Record<string, unknown>> {
    const said = await this.ask(name, ...args);
    if (!object(said)) throw new TypeError(`${name} of ${this.version} gave no object`);
    return said;
  }

  #allowed(path: string, among: "public" | "private"): boolean {
    const clean = /^\/[\w./-]*$/.test(path) && !path.includes("..") && !path.includes("//");
    return (
      clean &&
      this.manifest[among].some((p) => path === p || path.startsWith(p.endsWith("/") ? p : `${p}/`))
    );
  }
  /** Whether a path is read with a key: its answer is about the owner's account. */
  isPrivate(path: string): boolean {
    return this.#allowed(path, "private");
  }

  /** A GET the package's manifest allows; a private one with this read-only key. */
  async read(path: string, query: Record<string, unknown>, key: VenueKey | null): Promise<unknown> {
    const own = this.isPrivate(path);
    if (!own && !this.#allowed(path, "public"))
      throw new Refused(`${this.manifest.id} does not allow reading ${path}`);
    const words = new URLSearchParams(
      Object.entries(query).map(([k, v]) => [k, String(v)]),
    ).toString();
    const full = words ? `${path}?${words}` : path;
    if (!own) return this.fetch(full, {});
    if (key === null) throw new Refused(`no read-only key to read ${path} with`);
    const asked = { method: "GET", path: full, body: "" };
    return this.fetch(full, await this.algorithm.sign(key, iso(this.#now()), asked));
  }
  look(where: Record<string, unknown>, key: VenueKey | null): Promise<unknown> {
    if (typeof where.path !== "string" || !object(where.query))
      throw new TypeError("a place to read has a path and a query");
    return this.read(where.path, where.query, key);
  }

  fetch(full: string, signed: Record<string, string>): Promise<unknown> {
    return this.#exchange(full, { headers: signed });
  }

  async #exchange(full: string, how: BunFetchRequestInit): Promise<unknown> {
    const headers = {
      ...AGENT,
      ...(how.headers as Record<string, string>),
      ...(this.#config.demo ? this.algorithm.demo : {}),
    };
    try {
      const r = await this.#http(this.#base + full, {
        ...how,
        headers,
        redirect: "manual",
        signal: AbortSignal.any([this.#stop, AbortSignal.timeout(SECONDS * 1000)]),
      });
      if (r.status >= 500) throw new NoAnswer(`${r.status} from ${this.manifest.id}`);
      return (await r.json()) as unknown;
    } catch (e) {
      if (e instanceof NoAnswer) throw e;
      throw new NoAnswer(`${nameOf(e)} from ${this.manifest.id}`);
    }
  }

  /** Why a request the package built may not be sent; the engine's own check. */
  requestProblem(request: unknown): string | null {
    if (!object(request) || Object.keys(request).sort().join() !== "body,method,path")
      return "the venue package built no request";
    if (request.method !== "POST" || !this.manifest.orders.includes(String(request.path)))
      return `orders may not go to ${String(request.method)} ${String(request.path)}`;
    try {
      JSON.parse(request.body as string);
    } catch {
      return "the request body is not JSON";
    }
    return typeof request.body === "string" ? null : "the request body is not JSON";
  }

  /** Sends what the phone signed, once. Raises NoAnswer when it may have arrived. */
  send(request: VenueRequest, signed: Record<string, string>, at: string): Promise<unknown> {
    return this.#exchange(request.path, {
      method: "POST",
      body: request.body,
      headers: {
        "content-type": "application/json",
        ...signed,
        ...this.algorithm.deadline(at, this.window),
      },
      // A connection of its own: on a used one that the venue just closed, a client may send again
      // by itself.
      keepalive: false,
    });
  }
}
