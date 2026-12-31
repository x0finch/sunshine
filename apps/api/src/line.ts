// The engine's line, as the rest of the back end knows it.
import { glance, LINE, LOOKS, show } from "@sunshine/shared/link";
import { sql } from "drizzle-orm";
import { dbOf, first } from "./db.ts";
import type { Env } from "./env.ts";
import { ON_LINE } from "./state.ts";

/** There is one engine, so one object that holds its line. */
const hub = (env: Env) => env.HUB.getByName("engine");

/** Hands a request for the line over to where it is kept. */
export const join = (env: Env, request: Request): Promise<Response> => hub(env).fetch(request);

/** Every five minutes: a line that says nothing any more is ended, and one that is written down but not
 * there is none. The engine is then taken for gone as soon as it has not called for long enough,
 * which after a silent line is at once. */
export async function watch(env: Env): Promise<void> {
  if (!(await onLine(env))) return;
  try {
    await hub(env).look();
  } catch (e) {
    console.error("the engine's line could not be looked at", e);
  }
}

const onLine = async (env: Env): Promise<boolean> => {
  const line = await first<{ open: number }>(dbOf(env), sql`SELECT ${ON_LINE} open`);
  return line?.open === 1;
};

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

/** Somebody looks at a strategy: the engine, which says figures seldom while nobody does, is asked
 * for them. On its line only; without one it says them as often as it always did. */
export async function looked(env: Env, id: string, updatedAt: string): Promise<void> {
  if (Date.now() - Date.parse(updatedAt) < LOOKS.askAfterMs) return;
  if (await onLine(env)) await say(env, show(id));
}

/** Somebody reads a list of strategies: of those that run and of which nothing was said lately, the
 * engine is asked whether they stand as stored. Whether it was asked: then what it says is here in
 * a moment. */
export async function glanced(
  env: Env,
  strategies: { id: string; state: string; updatedAt: string }[],
): Promise<boolean> {
  const old = strategies.filter(
    (s) => s.state !== "off" && Date.now() - Date.parse(s.updatedAt) >= LOOKS.askAfterMs,
  );
  if (!old.length || !(await onLine(env))) return false;
  await say(env, glance(old.map((s) => s.id)));
  return true;
}
