// When a strategy's timed actions come next: its timetable, kept with it, so that a restart loses none.
// What its manifest says it starts with; what the strategy sets while it runs changes it.
import { cronProblem } from "@sunshine/strategy/cron";
import { settable, timedOf, type Manifest } from "@sunshine/strategy/package";
import { iso, plus, Refused } from "../util.ts";

/** How an entry comes again: by a cron in UTC, every so many seconds as a version of before cron had
 * it, or once. */
export type Comes = { cron: string } | { every: number } | { once: true };
export interface Entry {
  comes: Comes;
  /** When it is due. */
  next: string;
  /** The strategy set it while it ran; its manifest did not. */
  own: boolean;
  /** Calls begun for the time that is due, none of which ended: it is given up at the third. */
  tries: number;
}
export type Timetable = Record<string, Entry>;
/** What a strategy asks for with ctx.cron: a cron, one moment, or nothing. */
export type Wanted = { cron: string } | { at: string } | null;

/** Given up for the time that is due, when the process fell this often at it. */
export const MOST_TRIES = 3;
/** The furthest ahead one moment may be set. */
const FURTHEST = 366 * 86_400;
/** The soonest one moment comes: what is set for now or before comes after this. */
const SOONEST = 1;

/** The first time after `after` that the cron names, in UTC. */
export function nextOf(cron: string, after: Date): string {
  const next = Bun.cron.parse(cron, after, { tz: "UTC" });
  if (next === null) throw new Refused(`“${cron}”永远不会到`);
  return iso(next);
}

/** As the manifest says, from now. Times an engine of before kept for an action stay its times. */
export function timetableOf(m: Manifest, now: Date, kept: Record<string, string> = {}): Timetable {
  const out: Timetable = {};
  for (const [name, schedule] of Object.entries(timedOf(m))) {
    if (schedule === null) continue;
    // What comes every so often comes at once, as it always did; a cron at its first time.
    const first = "every" in schedule ? iso(now) : nextOf(schedule.cron, now);
    out[name] = { comes: schedule, next: kept[name] ?? first, own: false, tries: 0 };
  }
  return out;
}

const wanted = (given: unknown): Wanted => {
  if (given === null) return null;
  const object = typeof given === "object" && !Array.isArray(given) ? given : {};
  const { cron, at } = object as Record<string, unknown>;
  if (typeof cron === "string") return { cron };
  if (typeof at === "string") return { at };
  throw new Refused("ctx.cron takes a cron text, a Date or null");
};

/** The timetable after the strategy asked for this. Raises Refused for what may not be. */
export function written(
  table: Timetable,
  m: Manifest,
  name: string,
  given: unknown,
  now: Date,
): Timetable {
  if (!settable(m).includes(name))
    throw new Refused(`manifest 里没有叫 “${name}” 的定时 action，这次做的都不算`);
  const asked = wanted(given);
  const { [name]: old, ...rest } = table;
  if (asked === null) return rest;
  if ("cron" in asked) {
    const problem = cronProblem(asked.cron);
    if (problem) throw new Refused(`ctx.cron("${name}"): ${problem}`);
    // The same again changes nothing, so a strategy may say it at every call.
    if (old !== undefined && "cron" in old.comes && old.comes.cron === asked.cron) return table;
    const next = nextOf(asked.cron, now);
    return { ...rest, [name]: { comes: { cron: asked.cron }, next, own: true, tries: 0 } };
  }
  const at = Date.parse(asked.at);
  if (Number.isNaN(at)) throw new Refused(`ctx.cron("${name}"): the time is none`);
  if (at > plus(now, FURTHEST).getTime()) throw new Refused(`ctx.cron("${name}"): 最晚一年内`);
  const next = iso(new Date(Math.max(at, plus(now, SOONEST).getTime())));
  if (old !== undefined && "once" in old.comes && old.next === next) return table;
  return { ...rest, [name]: { comes: { once: true }, next, own: true, tries: 0 } };
}

/** The timed action due first, or null when none is. */
export function dueOf(table: Timetable, now: Date): string | null {
  const due = Object.entries(table)
    .filter(([, e]) => Date.parse(e.next) <= now.getTime())
    .sort(([, a], [, b]) => Date.parse(a.next) - Date.parse(b.next));
  return due[0]?.[0] ?? null;
}

/** Seconds until the next comes, or null when nothing will. */
export function untilNext(table: Timetable, now: Date): number | null {
  const times = Object.values(table).map((e) => (Date.parse(e.next) - now.getTime()) / 1000);
  return times.length ? Math.min(...times) : null;
}

/** It was tried once more for the time that is due. */
export function tried(table: Timetable, name: string): Timetable {
  const e = table[name];
  return e === undefined ? table : { ...table, [name]: { ...e, tries: e.tries + 1 } };
}

/** Once it came: when it comes next, from now and not from when it was due, so that what was missed
 * comes once. What comes once is done. */
export function onward(table: Timetable, name: string, now: Date): Timetable {
  const { [name]: e, ...rest } = table;
  if (e === undefined) return table;
  if ("once" in e.comes) return rest;
  let next: string;
  if ("cron" in e.comes) next = nextOf(e.comes.cron, now);
  else {
    const after = plus(new Date(e.next), e.comes.every);
    next = iso(after > now ? after : plus(now, e.comes.every));
  }
  return { ...rest, [name]: { ...e, next, tries: 0 } };
}
