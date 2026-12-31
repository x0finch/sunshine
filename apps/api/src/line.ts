// The engine's line, as the rest of the back end knows it.
import { LINE } from "@sunshine/shared/link";
import type { Env } from "./env.ts";
import { ON_LINE } from "./state.ts";

/** There is one engine, so one object that holds its line. */
const hub = (env: Env) => env.HUB.getByName("engine");

/** Hands a request for the line over to where it is kept. */
export const join = (env: Env, request: Request): Promise<Response> => hub(env).fetch(request);

/** Every five minutes: a line that says nothing any more is ended, and one that is written down but not
 * there is none. The engine is then taken for gone as soon as it has not called for long enough,
 * which after a silent line is at once. */
export async function watch(env: Env, at = Date.now()): Promise<void> {
  if (!(await onLine(env))) return;
  let alive: number;
  try {
    alive = await hub(env).check(at);
  } catch (e) {
    console.error("the engine's line could not be looked at", e);
    return;
  }
  if (alive === 0) await hub(env).silent();
}

const onLine = async (env: Env): Promise<boolean> =>
  (await env.DB.prepare(`SELECT ${ON_LINE} open`).first<number>("open")) === 1;

/** Says that there is something for the engine. It finds it without being told too, only later, so
 * that this fails keeps nothing from being stored. */
export const nudge = (env: Env): Promise<void> => say(env, LINE.nudge);

async function say(env: Env, word: string): Promise<void> {
  try {
    await hub(env).say(word);
  } catch (e) {
    console.error(`the engine was not told: ${word}`, e);
  }
}

/** How old what is stored of a strategy may be before the engine is asked how it stands now. */
const FRESH_MS = 55_000;
/** Somebody looks at a strategy: the engine, which says figures seldom while nobody does, is asked
 * for them. On its line only; without one it says them as often as it always did. */
export async function looked(env: Env, id: string, updatedAt: string): Promise<void> {
  if (Date.now() - Date.parse(updatedAt) < FRESH_MS) return;
  if (await onLine(env)) await say(env, LINE.show + id);
}

/** Somebody reads a list of strategies: of those that run and of which nothing was said lately, the
 * engine is asked whether they stand as stored. Whether it was asked: then what it says is here in
 * a moment. */
export async function glanced(
  env: Env,
  strategies: { id: string; state: string; updatedAt: string }[],
): Promise<boolean> {
  const old = strategies.filter(
    (s) => s.state !== "off" && Date.now() - Date.parse(s.updatedAt) >= FRESH_MS,
  );
  if (!old.length || !(await onLine(env))) return false;
  await say(env, LINE.glance + old.map((s) => s.id).join(","));
  return true;
}
