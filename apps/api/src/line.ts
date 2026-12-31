// The engine's line, as the rest of the back end knows it.
import type { Env } from "./env.ts";

/** There is one engine, so one object that holds its line. */
const hub = (env: Env) => env.HUB.getByName("engine");

/** Hands a request for the line over to where it is kept. */
export const join = (env: Env, request: Request): Promise<Response> => hub(env).fetch(request);

/** Every minute: a line that says nothing any more is ended, and one that is written down but not
 * there is none. The engine is then taken for gone as soon as it has not called for long enough,
 * which after a silent line is at once. */
export async function watch(env: Env, at = Date.now()): Promise<void> {
  const linked = await env.DB.prepare(
    "SELECT linked FROM engineLink WHERE id = 'engine'",
  ).first<number>("linked");
  if (!linked) return;
  let alive: number;
  try {
    alive = await hub(env).check(at);
  } catch (e) {
    console.error("the engine's line could not be looked at", e);
    return;
  }
  if (alive === 0)
    await env.DB.prepare(
      "UPDATE engineLink SET linked = 0 WHERE id = 'engine' AND linked = 1",
    ).run();
}

/** Says that there is something for the engine. It finds it without being told too, only later, so
 * that this fails keeps nothing from being stored. */
export async function nudge(env: Env): Promise<void> {
  try {
    await hub(env).nudge();
  } catch (e) {
    console.error("the engine was not told that there is something for it", e);
  }
}
