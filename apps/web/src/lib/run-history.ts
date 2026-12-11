// How a strategy's equity and trading state changed over time (#72 phase 2), from what its
// host's risk monitor already records: `equity_snapshots` on each sample, `risk_events` on each
// tightening. Nothing here is stored by the console.
import type { EquityPoint, StateChange } from "./server/tables.ts";

/** The time zone the engine's Telegram messages use (`arb/obs/zh.py`); "today" starts there. */
export const DISPLAY_TZ = "America/Vancouver";

export const RANGES = {
  "1d": { label: "1 天", secs: 86_400, step: 300 },
  "7d": { label: "7 天", secs: 7 * 86_400, step: 3_600 },
  "30d": { label: "30 天", secs: 30 * 86_400, step: 14_400 },
} as const;

export type Range = keyof typeof RANGES;

export const isRange = (r: unknown): r is Range => typeof r === "string" && r in RANGES;

/** The parts of an instant on the wall clock of a time zone. */
function wall(
  t: number,
  tz: string,
): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(t)
      .map((p) => [p.type, Number(p.value)]),
  );
  return {
    y: parts.year,
    mo: parts.month,
    d: parts.day,
    h: parts.hour,
    mi: parts.minute,
    s: parts.second,
  };
}

/** The instant the day that holds `now` began in `tz`, ISO. Daylight saving is allowed for. */
export function midnight(now: number, tz: string = DISPLAY_TZ): string {
  const w = wall(now, tz);
  // The zone's offset at `now`, then at the guess: a clock change between them moves midnight.
  let guess = now - ((w.h * 60 + w.mi) * 60 + w.s) * 1000 - (now % 1000);
  const g = wall(guess, tz);
  if (g.d !== w.d || g.h !== 0) guess += (g.d !== w.d ? 24 - g.h : -g.h) * 3_600_000;
  return new Date(guess).toISOString();
}

/** A point on the equity curve: its time label and value. */
export interface CurvePoint {
  ts: string;
  equity: number;
}

export const curveOf = (points: EquityPoint[]): CurvePoint[] =>
  points
    .map((p) => ({ ts: p.ts, equity: Number(p.equity) }))
    .filter((p) => Number.isFinite(p.equity));

/** A time on the curve's axis: the hour within a day, the date and hour beyond. */
export function axisLabel(ts: string, range: Range, tz: string = DISPLAY_TZ): string {
  const w = wall(Date.parse(ts), tz);
  const two = (n: number) => String(n).padStart(2, "0");
  const time = `${two(w.h)}:${two(w.mi)}`;
  return range === "1d" ? time : `${two(w.mo)}-${two(w.d)} ${time}`;
}

/**
 * Each change of the strategy's trading state, newest first. Tightenings come from its risk
 * monitor's records. A resume is not recorded there, so the row as it is now is shown too when
 * it changed after the last tightening: that is the latest resume, or the state the strategy
 * started in.
 */
export function stateHistory(tightenings: StateChange[], now: StateChange | null): StateChange[] {
  if (now === null) return tightenings;
  const last = tightenings[0];
  // The monitor writes the row and its record within the same moment; a later write is news.
  const newer = last === undefined || Date.parse(now.ts) - Date.parse(last.ts) > 5_000;
  return newer ? [now, ...tightenings] : tightenings;
}
