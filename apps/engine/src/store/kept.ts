// How the engine reaches what it keeps at the frontend, and only there: when it starts it is given a
// number, under which alone its calls are taken from then on, and reads back what it kept.
import type { BeginAnswer, CoursePage, StoredThing, ThingsPage } from "@sunshine/shared/records";
import type { Config } from "../config.ts";
import type { Http } from "../door.ts";
import type { Pass } from "../pass.ts";
import { NoAnswer } from "../util.ts";
import { HISTORY_CHARACTERS, type Loaded, type Package, type ReadBack } from "./store.ts";

/** Another engine started after this one: what this one says is refused from now on. */
export class Superseded extends Error {}

/** Whose history the engine reads back: it goes by whether a version ever ran. */
const HISTORY_OF = ["packageVersion"];

export class Kept {
  readonly #config: Config;
  readonly #http: Http;
  readonly #pass: Pass;
  readonly #signal: AbortSignal;

  constructor(config: Config, http: Http, pass: Pass, signal: AbortSignal) {
    this.#config = config;
    this.#http = http;
    this.#pass = pass;
    this.#signal = signal;
  }

  /** One call to the frontend with the engine's session, and what it answered as JSON. Raises
   * NoAnswer when it did not answer as it should, Superseded when another engine took over. */
  async call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const session = await this.#pass.held();
    const r = await this.#http(`${this.#config.url}${path}`, {
      method: init.method ?? "GET",
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
      headers: { authorization: `Bearer ${session}`, "content-type": "application/json" },
      redirect: "manual",
      signal: AbortSignal.any([this.#signal, AbortSignal.timeout(20_000)]),
    });
    // Its session is over: the next call shows the credential again.
    if (r.status === 401) this.#pass.refused(session);
    if (r.status === 409) throw new Superseded("another engine took over");
    if (r.status !== 200) throw new NoAnswer(`the frontend answered ${r.status} to ${path}`);
    const answered: unknown = await r.json();
    return answered as T;
  }

  /** Starts as the one engine, and is told whether what an engine kept on its disk came over. */
  begin(): Promise<BeginAnswer> {
    return this.call<BeginAnswer>("/engine/begin", { method: "POST" });
  }

  /** Every thing that was kept. `alive` is called after each page. */
  async things(alive: () => void = () => {}): Promise<StoredThing[]> {
    const things: StoredThing[] = [];
    let after = "";
    do {
      alive();
      const page = await this.call<ThingsPage>(`/engine/things?after=${encodeURIComponent(after)}`);
      things.push(...page.things);
      after = page.next;
    } while (after);
    return things;
  }

  /** The latest points of a figure since then, the oldest first, a page at a time: as many as asked
   * for or as fit what a strategy is given at once. `cut` where there is more before them. */
  async points(strategy: string, field: string, since: string, most: number): Promise<ReadBack> {
    const out: [string, unknown][] = [];
    let before = "";
    let characters = 0;
    for (;;) {
      const q = new URLSearchParams({ strategy, name: field, since, before, most: String(most) });
      const page = await this.call<CoursePage>(`/engine/points?${q}`);
      let taken = 0;
      for (const p of page.points) {
        if (out.length >= most || characters >= HISTORY_CHARACTERS) break;
        out.push(p);
        characters += p[0].length + JSON.stringify(p[1]).length + 6;
        taken += 1;
      }
      // Cut where something is left that was not taken: of this page, or after it.
      const left = taken < page.points.length || page.next !== null;
      const full = out.length >= most || characters >= HISTORY_CHARACTERS;
      if (full || page.next === null) return { points: out.reverse(), cut: full && left };
      before = page.next;
    }
  }

  /** Everything that was kept, for the engine that just began. */
  async read(begun: BeginAnswer, alive: () => void = () => {}): Promise<Loaded> {
    const things = await this.things(alive);
    const packages: Package[] = [];
    for (;;) {
      const seq = packages.at(-1)?.seq ?? 0;
      const page = await this.call<Package[]>(`/engine/packages?after=${seq}`);
      if (!page.length) break;
      packages.push(...page);
    }
    const { generation, counters, history } = begun;
    return {
      generation,
      things,
      history: {
        machines: HISTORY_OF,
        rows: history.map((h) => ({ machine: "packageVersion", ...h })),
      },
      counters: { order: counters.order, notice: counters.notice },
      packages,
      lastPackage: counters.package,
    };
  }
}
