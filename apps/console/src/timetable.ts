// When a strategy's timed actions come, as the phone reads it: the strategy writes them in UTC, and
// the engine says only by what cron each comes (`TimedEntry`). croner reckons the times; cronstrue
// says in words how often.
import type { StrategyRecord, TimedEntry } from "@sunshine/shared/records";
import { nextRun, previousRun } from "@sunshine/strategy/cron";
import cronstrue from "cronstrue";
import "cronstrue/locales/zh_CN";

/** How long after its time a run may come before it is taken for missed. */
const GRACE = 10 * 60_000;
const NUMBER = /^\d+$/;
const two = (n: number) => String(n).padStart(2, "0");

/** How often it comes, in the phone's time. cronstrue has no time zone, so what comes at an hour is
 * said by the time it comes here; what comes every so many minutes is the same everywhere. */
export function howOf(e: TimedEntry): string {
  if ("at" in e.comes) return "只一次";
  const cron = e.comes.cron.trim();
  const [minute, hour, day, month, weekday] = cron.split(/\s+/);
  const words = (): string =>
    cronstrue.toString(cron, { locale: "zh_CN", use24HourTimeFormat: true });
  if (hour === "*") return words();
  const daily = day === "*" && month === "*" && weekday === "*";
  if (daily && NUMBER.test(minute ?? "") && NUMBER.test(hour ?? "")) {
    const at = new Date(Date.UTC(2027, 0, 1, Number(hour), Number(minute)));
    return `每天 ${two(at.getHours())}:${two(at.getMinutes())}`;
  }
  return `${words()}（UTC）`;
}

/** When it comes next: null when it never comes again. */
export function nextOf(e: TimedEntry, now: number): number | null {
  if ("at" in e.comes) return Date.parse(e.comes.at);
  return nextRun(e.comes.cron, new Date(now))?.getTime() ?? null;
}

/** It missed a time it should have come at. One that comes once a day is not late the rest of the
 * day; one that only answers buttons is never late. An engine of before said no timetable: a day
 * without work is late then. */
export function isLate(s: StrategyRecord, now: number): boolean {
  if (s.state === "off" || !s.updatedAt) return false;
  const worked = Date.parse(s.updatedAt);
  if (s.timetable === undefined) return now - worked > 86_400_000;
  const by = new Date(now - GRACE);
  return s.timetable.some((e) => {
    const due = "at" in e.comes ? Date.parse(e.comes.at) : previousRun(e.comes.cron, by)?.getTime();
    return due !== undefined && due <= by.getTime() && due > worked;
  });
}
