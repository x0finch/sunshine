// Per-agent request limits, counted in the console's own memory: the console is one process
// on one machine, and a restart only empties the current minute.
import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";

export interface Refusal {
  reason: string;
  retryAfterSeconds: number;
  /** True for the first refusal of a minute, the one the audit log keeps. */
  first: boolean;
}

export interface Limits {
  /** Counts any MCP request of the agent. */
  request(agent: string): Promise<Refusal | null>;
  /** Counts an order request, on top of `request`. */
  order(agent: string): Promise<Refusal | null>;
}

function perMinute(points: number, what: string) {
  const limiter = new RateLimiterMemory({ points, duration: 60 });
  return async (agent: string): Promise<Refusal | null> => {
    try {
      await limiter.consume(agent);
      return null;
    } catch (e) {
      if (!(e instanceof RateLimiterRes)) throw e;
      const retryAfterSeconds = Math.max(1, Math.ceil(e.msBeforeNext / 1000));
      return {
        reason: `rate limit: at most ${points} ${what} per minute for one agent; try again in ${retryAfterSeconds} s`,
        retryAfterSeconds,
        first: e.consumedPoints === points + 1,
      };
    }
  };
}

export function createLimits(opts: { requestsPerMinute: number; ordersPerMinute: number }): Limits {
  return {
    request: perMinute(opts.requestsPerMinute, "requests"),
    order: perMinute(opts.ordersPerMinute, "order requests"),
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

export function limitsFromEnv(): Limits {
  return createLimits({
    requestsPerMinute: setting("MCP_REQUESTS_PER_MINUTE", 60),
    ordersPerMinute: setting("MCP_ORDER_REQUESTS_PER_MINUTE", 6),
  });
}
