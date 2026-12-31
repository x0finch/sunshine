// The Worker as index.ts is, in a drill: with a clock that can be put forward, so that what the Worker
// waits half a minute for is not waited for there. Nothing of this is in the Worker itself, and
// wrangler.jsonc names worker.ts, so one that is deployed has no such clock.
import type { Env } from "../src/env.ts";
import worker from "../src/index.ts";

export { Hub } from "../src/hub.ts";

/** Where a drill says how far ahead the clock is, in milliseconds. */
const CLOCK = "/api/drill/clock";
const realNow = Date.now.bind(Date);
let ahead = 0;
// The Worker reads the time here and nowhere else.
Date.now = () => realNow() + ahead;

export default {
  async fetch(request, env, context) {
    const { pathname } = new URL(request.url);
    if (pathname !== CLOCK) return worker.fetch(request, env, context);
    const said = await request.text();
    const next = Number(said);
    // It only ever goes on: a clock put back would take back what was already told.
    if (said === "" || !Number.isFinite(next) || next < ahead)
      return new Response(`not a time ahead of ${ahead}: ${said}`, { status: 400 });
    ahead = next;
    return new Response(null, { status: 204 });
  },
  scheduled: (event, env) => worker.scheduled(event, env),
} satisfies ExportedHandler<Env>;
