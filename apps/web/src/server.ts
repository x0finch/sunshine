// The Worker's entry: TanStack Start's own handler, with each request's database pools opened
// for that request, through its Hyperdrive bindings, and closed after it (see
// `withRequestPools`).
import handler from "@tanstack/react-start/server-entry";
import { withRequestPools } from "./lib/server/db.ts";

interface Hyperdrive {
  readonly connectionString: string;
}

interface Env {
  MAIN_DB: Hyperdrive;
  ITEM_STORE: Hyperdrive;
}

interface Context {
  waitUntil(promise: Promise<unknown>): void;
}

export default {
  fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    return withRequestPools(
      async () => handler.fetch(request),
      (done) => ctx.waitUntil(done),
      { main: env.MAIN_DB.connectionString, items: env.ITEM_STORE.connectionString },
    );
  },
};
