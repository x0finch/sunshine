// The engine's line, as the rest of the back end knows it.
import type { Env } from "./env.ts";

/** There is one engine, so one object that holds its line. */
const hub = (env: Env) => env.HUB.getByName("engine");

/** Hands a request for the line over to where it is kept. */
export const join = (env: Env, request: Request): Promise<Response> => hub(env).fetch(request);

/** Says that there is something for the engine. It finds it without being told too, only later, so
 * that this fails keeps nothing from being stored. */
export async function nudge(env: Env): Promise<void> {
  try {
    await hub(env).nudge();
  } catch (e) {
    console.error("the engine was not told that there is something for it", e);
  }
}
