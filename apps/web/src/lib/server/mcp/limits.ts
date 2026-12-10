// What the agents may ask of the console. Each agent has two per-minute limits: one on any
// request, one on order requests. All agents together have one daily budget of database
// queries: on the Workers free plan Hyperdrive allows 100,000 a day for the whole console and
// then fails every query, pages included, until 00:00 UTC
// (https://developers.cloudflare.com/hyperdrive/platform/pricing/). A request is let in while
// the day's budget is not spent and is charged what it actually sent afterwards.
//
// On Workers each instance has its own memory, so the counters live in one Durable Object
// (`limits-object.ts`); in Node, and in the tests, in the process.

export interface Refusal {
  reason: string;
  retryAfterSeconds: number;
  /** True for the first refusal of a window, the one the audit log keeps. */
  first: boolean;
}

export interface Limits {
  /** Counts any MCP request of the agent, and refuses it once the day's budget is spent. */
  request(agent: string): Promise<Refusal | null>;
  /** Counts an order request, on top of `request`. */
  order(agent: string): Promise<Refusal | null>;
  /** Charges the day's budget with the queries a request sent. */
  spend(queries: number): Promise<void>;
}

export interface Settings {
  requestsPerMinute: number;
  ordersPerMinute: number;
  /** Database queries all agents' requests together may send in one UTC day. */
  queriesPerDay: number;
}

export type Kind = "request" | "order";

const MINUTE = 60_000;
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

/** A day's spent budget, as kept across restarts. */
export interface Day {
  date: string;
  spent: number;
}

/**
 * The counters themselves. A window opens at an agent's first request and lasts a minute; a
 * refused request counts too, so the first refusal of a window can be told from the rest.
 */
export class Counters {
  readonly #windows = new Map<string, { opened: number; used: number }>();
  #day: Day = { date: "", spent: 0 };
  #refusedToday = false;

  constructor(day?: Day) {
    if (day) this.#day = day;
  }

  get day(): Day {
    return { ...this.#day };
  }

  take(kind: Kind, agent: string, settings: Settings, now: number): Refusal | null {
    if (kind === "request") {
      const spent = this.#spentOn(now);
      if (spent >= settings.queriesPerDay) {
        const first = !this.#refusedToday;
        this.#refusedToday = true;
        const midnight = Date.parse(`${utcDay(now)}T00:00:00Z`) + 24 * 60 * MINUTE;
        return {
          reason: `daily limit: the agents together may cause at most ${settings.queriesPerDay} database queries a day, and today's are used up; it resets at 00:00 UTC`,
          retryAfterSeconds: Math.max(1, Math.ceil((midnight - now) / 1000)),
          first,
        };
      }
    }
    const points = kind === "request" ? settings.requestsPerMinute : settings.ordersPerMinute;
    const what = kind === "request" ? "requests" : "order requests";
    const key = `${kind}\u0000${agent}`;
    let window = this.#windows.get(key);
    if (window === undefined || now - window.opened >= MINUTE) {
      window = { opened: now, used: 0 };
      this.#windows.set(key, window);
    }
    window.used++;
    if (window.used <= points) return null;
    const retryAfterSeconds = Math.max(1, Math.ceil((window.opened + MINUTE - now) / 1000));
    return {
      reason: `rate limit: at most ${points} ${what} per minute for one agent; try again in ${retryAfterSeconds} s`,
      retryAfterSeconds,
      first: window.used === points + 1,
    };
  }

  spend(queries: number, now: number): Day {
    this.#spentOn(now);
    this.#day.spent += Math.max(0, Math.floor(queries));
    return this.day;
  }

  #spentOn(now: number): number {
    const today = utcDay(now);
    if (this.#day.date !== today) {
      this.#day = { date: today, spent: 0 };
      this.#refusedToday = false;
      // Windows older than a minute say nothing any more.
      for (const [key, w] of this.#windows) if (now - w.opened >= MINUTE) this.#windows.delete(key);
    }
    return this.#day.spent;
  }
}

/** Limits counted in this process. */
export function createLimits(opts: {
  requestsPerMinute: number;
  ordersPerMinute: number;
  queriesPerDay?: number;
}): Limits {
  const settings: Settings = { queriesPerDay: Number.POSITIVE_INFINITY, ...opts };
  const counters = new Counters();
  return {
    request: async (agent) => counters.take("request", agent, settings, Date.now()),
    order: async (agent) => counters.take("order", agent, settings, Date.now()),
    spend: async (queries) => {
      counters.spend(queries, Date.now());
    },
  };
}

function setting(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1)
    throw new Error(`${name} must be a whole number above 0`);
  return value;
}

/**
 * The limits as configured. The daily budget leaves most of Hyperdrive's 100,000 queries to
 * the humans' pages; the arithmetic is in docs/v2-setup.md.
 */
export function settingsFromEnv(): Settings {
  return {
    requestsPerMinute: setting("MCP_REQUESTS_PER_MINUTE", 60),
    ordersPerMinute: setting("MCP_ORDER_REQUESTS_PER_MINUTE", 6),
    queriesPerDay: setting("MCP_QUERIES_PER_DAY", 40_000),
  };
}

/** A Durable Object namespace, as much of it as the limits use. */
export interface LimitsNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

/** Limits counted by the one Durable Object every Worker instance asks. */
export function durableLimits(namespace: LimitsNamespace, settings: Settings): Limits {
  const ask = async (path: string, body: unknown): Promise<Response> => {
    const counter = namespace.get(namespace.idFromName("all-agents"));
    const response = await counter.fetch(
      new Request(`https://limits${path}`, { method: "POST", body: JSON.stringify(body) }),
    );
    if (!response.ok) throw new Error(`limits: ${path} answered ${response.status}`);
    return response;
  };
  const take = async (kind: Kind, agent: string) =>
    (await (await ask("/take", { kind, agent, settings })).json()) as Refusal | null;
  return {
    request: (agent) => take("request", agent),
    order: (agent) => take("order", agent),
    spend: async (queries) => {
      await ask("/spend", { queries });
    },
  };
}

let namespace: LimitsNamespace | undefined;

/** The Worker entry hands over its Durable Object binding here before serving a request. */
export function useLimitsNamespace(ns: LimitsNamespace): void {
  namespace = ns;
}

/** Limits as this runtime keeps them: in the Durable Object on Workers, else in the process. */
export function limitsFromEnv(): Limits {
  const settings = settingsFromEnv();
  return namespace ? durableLimits(namespace, settings) : createLimits(settings);
}
