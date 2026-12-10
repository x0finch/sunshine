// The one place every Worker instance counts the agents' requests. A Durable Object handles
// one request at a time (https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/),
// so two instances never both let in the request that was over. The day's spent budget is
// stored and survives the object being moved or restarted; the per-minute windows are not,
// and a restart only empties the current minute.
import { Counters, type Day, type Kind, type Settings } from "./limits.ts";

interface Storage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
}

interface State {
  storage: Storage;
  blockConcurrencyWhile<T>(work: () => Promise<T>): Promise<T>;
}

export class McpLimits {
  readonly #storage: Storage;
  #counters = new Counters();

  constructor(state: State) {
    this.#storage = state.storage;
    void state.blockConcurrencyWhile(async () => {
      const day = await this.#storage.get<Day>("day");
      if (day) this.#counters = new Counters(day);
    });
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/take") {
      const { kind, agent, settings } = (await request.json()) as {
        kind: Kind;
        agent: string;
        settings: Settings;
      };
      return Response.json(this.#counters.take(kind, agent, settings, Date.now()));
    }
    if (path === "/spend") {
      const { queries } = (await request.json()) as { queries: number };
      await this.#storage.put("day", this.#counters.spend(queries, Date.now()));
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  }
}
