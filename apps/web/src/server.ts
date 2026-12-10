// The Worker's entry: TanStack Start's own handler, with each request's database pools opened
// for that request, through its Hyperdrive bindings, and closed after it (see
// `withRequestPools`).
import handler from "@tanstack/react-start/server-entry";
import { withRequestPools } from "./lib/server/db.ts";
import { useLimitsNamespace, type LimitsNamespace } from "./lib/server/mcp/limits.ts";

// Workers finds a Durable Object's class among the entry's exports.
export { McpLimits } from "./lib/server/mcp/limits-object.ts";

interface Hyperdrive {
  readonly connectionString: string;
}

interface Env {
  MAIN_DB: Hyperdrive;
  ITEM_STORE: Hyperdrive;
  MCP_LIMITS: LimitsNamespace;
}

interface Context {
  waitUntil(promise: Promise<unknown>): void;
}

export default {
  fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    useLimitsNamespace(env.MCP_LIMITS);
    return withRequestPools(
      async () => handler.fetch(request),
      (done) => ctx.waitUntil(done),
      { main: env.MAIN_DB.connectionString, items: env.ITEM_STORE.connectionString },
    );
  },
};
