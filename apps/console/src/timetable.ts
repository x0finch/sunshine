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
export function howOf(e: TimedEntry, now = Date.now()): string {
  if ("at" in e.comes) return "只一次";
  const cron = e.comes.cron.trim();
  const [minute, hour, day, month, weekday] = cron.split(/\s+/);
  const words = (): string =>
    cronstrue.toString(cron, { locale: "zh_CN", use24HourTimeFormat: true });
  if (hour === "*") return words();
  const daily = day === "*" && month === "*" && weekday === "*";
  // By when it comes next: in summer time and out of it, the phone's clock says it right.
  const next = nextRun(cron, new Date(now));
  if (daily && NUMBER.test(minute ?? "") && NUMBER.test(hour ?? "") && next !== null)
    return `每天 ${two(next.getHours())}:${two(next.getMinutes())}`;
  return `${words()}（UTC）`;
}

/** When it comes next: null when it never comes again. */
export function nextOf(e: TimedEntry, now: number): number | null {
  if ("at" in e.comes) return Date.parse(e.comes.at);
  return nextRun(e.comes.cron, new Date(now))?.getTime() ?? null;
}

/** What the timetable shows: why nothing comes, or each entry with when it comes next, the soonest
 * first. A moment past that is still listed waits for the engine: it comes now. */
export type Shown =
  | { why: string; warn: boolean }
  | { rows: { key: string; title: string; own: boolean; how: string; at: number }[] };
export function shownOf(s: StrategyRecord | null, offline: boolean, now: number): Shown {
  if (s === null) return { why: "还没有上线，没有时间表", warn: false };
  if (s.state === "off")
    return { why: "策略已下线，到点不运行。重新上线后按清单重排。", warn: true };
  if (offline) return { why: "引擎离线，到点不运行。引擎回来后，错过的各补一次。", warn: true };
  const entries = s.timetable ?? [];
  if (entries.length === 0) return { why: "它不定时运行", warn: false };
  const rows = entries.flatMap((e) => {
    const at = nextOf(e, now);
    if (at === null) return [];
    return [{ key: e.name, title: e.title, own: e.own, how: howOf(e, now), at: Math.max(at, now) }];
  });
  return { rows: rows.sort((a, b) => a.at - b.at) };
}

/** It missed a time it should have come at. One that comes once a day is not late the rest of the
 * day; one that only answers buttons is never late. An engine of before said no timetable: a day
 * without work is late then. `lastRun`: when its latest run began, which is written at every call;
 * the strategy's record is said again only when it is another. */
export function isLate(s: StrategyRecord, now: number, lastRun?: string): boolean {
  if (s.state === "off" || !s.updatedAt) return false;
  const worked = Math.max(Date.parse(s.updatedAt), lastRun ? Date.parse(lastRun) : 0);
  if (s.timetable === undefined) return now - worked > 86_400_000;
  const by = new Date(now - GRACE);
  return s.timetable.some((e) => {
    const due = "at" in e.comes ? Date.parse(e.comes.at) : previousRun(e.comes.cron, by)?.getTime();
    return due !== undefined && due <= by.getTime() && due > worked;
  });
}
