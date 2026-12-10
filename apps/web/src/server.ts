// The Worker's entry: TanStack Start's own handler, with each request's database pools opened
// for that request and closed after it (see `withRequestPools`).
import handler from "@tanstack/react-start/server-entry";
import { withRequestPools } from "./lib/server/db.ts";

interface Context {
  waitUntil(promise: Promise<unknown>): void;
}

export default {
  fetch(request: Request, _env: unknown, ctx: Context): Promise<Response> {
    return withRequestPools(
      async () => handler.fetch(request),
      (done) => ctx.waitUntil(done),
    );
  },
};
