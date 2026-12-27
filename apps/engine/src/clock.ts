// When a strategy's actions are due. The times are kept with the strategy, so a restart loses none.
import { every, type Manifest } from "@sunshine/shared/package";
import { iso, plus } from "./util.ts";

const DAY = 86_400_000;
type Timer = { every: number } | { at: string };

export function timersOf(m: Manifest): Record<string, Timer> {
  if (m.old) return { tick: { every: m.old.every } };
  const out: Record<string, Timer> = {};
  for (const [name, a] of Object.entries(m.actions))
    if (a.every !== undefined) out[name] = { every: every(a.every) };
    else if (a.at !== undefined) out[name] = { at: a.at };
  return out;
}

/** The next time after `now` that a clock in UTC shows this. */
function nextAt(at: string, now: Date): Date {
  const today = Date.parse(`${iso(now).slice(0, 10)}T${at}:00.000Z`);
  return new Date(today > now.getTime() ? today : today + DAY);
}

/** From when a version is put on: what comes again and again comes at once, too. */
export const firstTimes = (m: Manifest, now: Date): Record<string, string> =>
  Object.fromEntries(
    Object.entries(timersOf(m)).map(([name, t]) => [
      name,
      iso("at" in t ? nextAt(t.at, now) : now),
    ]),
  );

/** After it came. What was missed meanwhile is not made up for: once is enough. */
export function nextTime(t: Timer, due: Date, now: Date): string {
  if ("at" in t) return iso(nextAt(t.at, now));
  const next = plus(due, t.every);
  const soonest = plus(now, 0.5);
  return iso(next > soonest ? next : soonest);
}
